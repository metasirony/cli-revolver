#!/usr/bin/env python3
"""Unified installer, runner, and status CLI for cli-revolver (CLIProxyAPI + Revolver)."""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import platform
import secrets
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent


def load_installer():
    spec = importlib.util.spec_from_file_location(
        "install_cliproxy", REPO_ROOT / "scripts" / "install-cliproxy.py"
    )
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


def config_dir() -> Path:
    if os.environ.get("CLIPROXY_CONFIG_DIR"):
        return Path(os.environ["CLIPROXY_CONFIG_DIR"]).expanduser()
    if platform.system() == "Windows" and os.environ.get("APPDATA"):
        return Path(os.environ["APPDATA"]) / "cli-proxy"
    return Path.home() / ".config" / "cli-proxy"


def resolve_cliproxy_bin() -> Path:
    manifest = json.loads((REPO_ROOT / "release.json").read_text(encoding="utf-8"))
    version = manifest["version"]
    binary_name = "cli-proxy-api.exe" if platform.system() == "Windows" else "cli-proxy-api"
    candidates = []
    if platform.system() != "Windows":
        candidates.append(Path.home() / ".local" / "bin" / binary_name)
        candidates.append(Path.home() / ".local" / "share" / "cli-proxy" / f"v{version}" / binary_name)
    else:
        local = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
        candidates.append(local / "cli-proxy" / f"v{version}" / binary_name)
    for path in candidates:
        if path.is_file():
            return path
    found = shutil.which(binary_name)
    if found:
        return Path(found)
    raise SystemExit('CLIProxyAPI binary not found. Run "python3 cli-revolver.py install" first.')


def write_secret(path: Path, value: str) -> None:
    path.write_text(value + "\n", encoding="utf-8")
    if platform.system() != "Windows":
        path.chmod(0o600)


def read_api_key(cfg_dir: Path) -> str | None:
    if os.environ.get("REVOLVER_API_KEY"):
        return os.environ["REVOLVER_API_KEY"].strip()
    key_file = cfg_dir / "api-key"
    if key_file.is_file():
        val = key_file.read_text(encoding="utf-8").strip()
        if val:
            return val
    cfg_yaml = cfg_dir / "config.yaml"
    if cfg_yaml.is_file():
        in_access = False
        in_keys = False
        for raw in cfg_yaml.read_text(encoding="utf-8").splitlines():
            line = raw.split("#", 1)[0]
            if not line.strip():
                continue
            indent = len(raw) - len(raw.lstrip())
            stripped = line.strip()
            if indent == 0:
                in_access = stripped == "access:"
                in_keys = False
                continue
            if in_access and stripped == "api-keys:":
                in_keys = True
                continue
            if in_access and in_keys and stripped.startswith("- "):
                return stripped[2:].strip().strip("'\"")
    return None


def cmd_install(args: argparse.Namespace) -> None:
    if platform.system() != "Windows":
        os.umask(0o077)

    installer = load_installer()
    binary = installer.install_cliproxy(archive_override=args.archive)

    if platform.system() != "Windows":
        local_bin = Path.home() / ".local" / "bin"
        local_bin.mkdir(parents=True, exist_ok=True)
        link = local_bin / "cli-proxy-api"
        if link.is_symlink() or link.exists():
            link.unlink()
        link.symlink_to(binary)
        installed_bin = link
    else:
        installed_bin = binary

    auth_dir = Path.home() / ".cli-proxy-api"
    auth_dir.mkdir(parents=True, exist_ok=True)
    if platform.system() != "Windows":
        auth_dir.chmod(0o700)

    cfg_dir = config_dir()
    cfg_dir.mkdir(parents=True, exist_ok=True)
    if platform.system() != "Windows":
        cfg_dir.chmod(0o700)

    cfg_yaml = cfg_dir / "config.yaml"
    if not cfg_yaml.exists() or args.force:
        api_key = "sk-revolver-" + secrets.token_hex(24)
        mgmt_key = secrets.token_hex(24)
        template = (REPO_ROOT / "config.template.yaml").read_text(encoding="utf-8")
        rendered = template.replace("REPLACE_WITH_LOCAL_API_KEY", api_key).replace(
            "REPLACE_WITH_LOCAL_MANAGEMENT_KEY", mgmt_key
        )
        cfg_yaml.write_text(rendered, encoding="utf-8")
        if platform.system() != "Windows":
            cfg_yaml.chmod(0o600)
        write_secret(cfg_dir / "api-key", api_key)
        write_secret(cfg_dir / "management-key", mgmt_key)
        print(f"Created {cfg_yaml} with fresh local keys.")
    else:
        print(f"Keeping existing {cfg_yaml} (pass --force to regenerate).")

    if args.systemd:
        install_systemd(installed_bin, cfg_dir, cfg_yaml)

    print("\nSetup complete.")
    if not args.systemd:
        print('Run both services together with: python3 cli-revolver.py start')
    print('Check health anytime with:       python3 cli-revolver.py status')


def install_systemd(cliproxy_bin: Path, cfg_dir: Path, cfg_yaml: Path) -> None:
    if platform.system() != "Linux":
        raise SystemExit("--systemd is only supported on Linux.")
    node_bin = shutil.which("node")
    if not node_bin:
        raise SystemExit("Node.js 22+ is required for Revolver (node not found in PATH).")

    unit_dir = Path.home() / ".config" / "systemd" / "user"
    unit_dir.mkdir(parents=True, exist_ok=True)

    cliproxy_unit = (
        (REPO_ROOT / "deploy" / "cliproxy.service.template")
        .read_text(encoding="utf-8")
        .replace("__CONFIG_DIR__", str(cfg_dir))
        .replace("__CLIPROXY_BIN__", str(cliproxy_bin))
        .replace("__CONFIG_YAML__", str(cfg_yaml))
    )
    revolver_unit = (
        (REPO_ROOT / "deploy" / "revolver.service.template")
        .read_text(encoding="utf-8")
        .replace("__NODE_BIN__", str(Path(node_bin).resolve()))
        .replace("__SERVER_MJS__", str(REPO_ROOT / "src" / "server.mjs"))
    )

    (unit_dir / "cliproxy.service").write_text(cliproxy_unit, encoding="utf-8")
    (unit_dir / "revolver.service").write_text(revolver_unit, encoding="utf-8")
    print(f"Installed systemd user units into {unit_dir}")

    subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
    subprocess.run(["systemctl", "--user", "enable", "--now", "cliproxy.service", "revolver.service"], check=True)
    print("Enabled and started cliproxy.service and revolver.service.")


def cmd_start(_args: argparse.Namespace) -> None:
    node_bin = shutil.which("node")
    if not node_bin:
        raise SystemExit("Node.js 22+ is required for Revolver (node not found in PATH).")

    cliproxy_bin = resolve_cliproxy_bin()
    cfg_dir = config_dir()
    cfg_yaml = cfg_dir / "config.yaml"
    if not cfg_yaml.is_file():
        raise SystemExit(f'Missing {cfg_yaml}. Run "python3 cli-revolver.py install" first.')

    procs: list[subprocess.Popen] = []

    def shutdown(*_sig):
        for p in reversed(procs):
            if p.poll() is None:
                p.terminate()
        deadline = time.time() + 5
        for p in reversed(procs):
            remaining = max(0.1, deadline - time.time())
            try:
                p.wait(timeout=remaining)
            except subprocess.TimeoutExpired:
                p.kill()

    signal.signal(signal.SIGINT, shutdown)
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, shutdown)

    print(f"Starting CLIProxyAPI ({cliproxy_bin}) ...")
    cliproxy = subprocess.Popen([str(cliproxy_bin), "-config", str(cfg_yaml)], cwd=str(cfg_dir))
    procs.append(cliproxy)

    time.sleep(0.8)
    if cliproxy.poll() is not None:
        raise SystemExit(f"CLIProxyAPI exited immediately with code {cliproxy.returncode}")

    print("Starting Revolver (src/server.mjs) ...")
    revolver = subprocess.Popen([node_bin, str(REPO_ROOT / "src" / "server.mjs")], cwd=str(REPO_ROOT))
    procs.append(revolver)

    try:
        while True:
            for name, proc in (("CLIProxyAPI", cliproxy), ("Revolver", revolver)):
                code = proc.poll()
                if code is not None:
                    print(f"{name} exited with code {code}; shutting down.", file=sys.stderr)
                    shutdown()
                    raise SystemExit(code)
            time.sleep(0.5)
    finally:
        shutdown()


def cmd_status(_args: argparse.Namespace) -> None:
    cfg_dir = config_dir()
    api_key = read_api_key(cfg_dir)
    if not api_key:
        raise SystemExit(f"Could not locate local API key in {cfg_dir}.")

    cliproxy_url = os.environ.get("CLIPROXY_URL", "http://127.0.0.1:8317").rstrip("/")
    revolver_host = os.environ.get("REVOLVER_HOST", "127.0.0.1")
    revolver_port = os.environ.get("REVOLVER_PORT", "18317")
    revolver_url = f"http://{revolver_host}:{revolver_port}"

    headers = {"Authorization": f"Bearer {api_key}"}

    try:
        req = urllib.request.Request(f"{cliproxy_url}/v1/models", headers=headers)
        with urllib.request.urlopen(req, timeout=5) as resp:
            models = json.load(resp).get("data", [])
        print(f"CLIProxyAPI ({cliproxy_url}): OK ({len(models)} models)")
    except Exception as exc:
        print(f"CLIProxyAPI ({cliproxy_url}): DOWN ({exc})")

    try:
        req = urllib.request.Request(f"{revolver_url}/health", headers=headers)
        with urllib.request.urlopen(req, timeout=10) as resp:
            accounts = json.load(resp)
        print(f"Revolver    ({revolver_url}): OK ({len(accounts)} subscriptions)")
        for acc in accounts:
            state = "available" if acc.get("available") else "exhausted/cooldown"
            print(f"  - {acc.get('prefix')}: {state} ({acc.get('models')} models)")
    except urllib.error.HTTPError as exc:
        print(f"Revolver    ({revolver_url}): HTTP {exc.code}")
    except Exception as exc:
        print(f"Revolver    ({revolver_url}): DOWN ({exc})")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    p_install = sub.add_parser("install", help="Install CLIProxyAPI and generate local config")
    p_install.add_argument("--archive", type=Path, help="Optional local CLIProxyAPI archive")
    p_install.add_argument("--force", action="store_true", help="Overwrite existing config.yaml")
    p_install.add_argument(
        "--systemd",
        action="store_true",
        help="Install and start Linux systemd user services (cliproxy + revolver)",
    )
    p_install.set_defaults(func=cmd_install)

    p_start = sub.add_parser("start", help="Run CLIProxyAPI and Revolver together in foreground")
    p_start.set_defaults(func=cmd_start)

    p_status = sub.add_parser("status", help="Check CLIProxyAPI and Revolver health")
    p_status.set_defaults(func=cmd_status)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
