#!/usr/bin/env python3
"""Download and install the pinned upstream CLIProxyAPI binary."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import tarfile
import tempfile
import urllib.request
import zipfile
from pathlib import Path, PurePosixPath

REPO_ROOT = Path(__file__).resolve().parent.parent


def normalize_arch(machine: str) -> str:
    m = machine.lower()
    if m in {"x86_64", "amd64"}:
        return "amd64"
    if m in {"aarch64", "arm64"}:
        return "arm64"
    return m


def sha256(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def extract_binary(archive: Path, archive_name: str, binary_name: str, destination: Path) -> None:
    if archive_name.endswith(".zip"):
        with zipfile.ZipFile(archive) as package:
            matches = [
                item
                for item in package.infolist()
                if not item.is_dir() and PurePosixPath(item.filename).name == binary_name
            ]
            if len(matches) != 1:
                raise SystemExit(f"Expected 1 {binary_name} in {archive_name}, found {len(matches)}")
            with package.open(matches[0]) as source, destination.open("wb") as output:
                shutil.copyfileobj(source, output)
    else:
        with tarfile.open(archive, "r:gz") as package:
            matches = [
                item
                for item in package.getmembers()
                if item.isfile() and PurePosixPath(item.name).name == binary_name
            ]
            if len(matches) != 1:
                raise SystemExit(f"Expected 1 {binary_name} in {archive_name}, found {len(matches)}")
            extracted = package.extractfile(matches[0])
            if extracted is None:
                raise SystemExit(f"Could not extract {binary_name} from {archive_name}")
            with extracted as source, destination.open("wb") as output:
                shutil.copyfileobj(source, output)


def default_install_path(version: str, binary_name: str) -> Path:
    if platform.system() == "Windows":
        base = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
        return base / "cli-proxy" / f"v{version}" / binary_name
    return Path.home() / ".local" / "share" / "cli-proxy" / f"v{version}" / binary_name


def install_cliproxy(
    destination: Path | None = None,
    archive_override: Path | None = None,
    manifest_path: Path | None = None,
) -> Path:
    manifest_file = manifest_path or (REPO_ROOT / "release.json")
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    key = f"{platform.system()}:{normalize_arch(platform.machine())}"
    if key not in manifest["assets"]:
        supported = ", ".join(sorted(manifest["assets"]))
        raise SystemExit(f"Unsupported platform {key}. Supported: {supported}")

    release = manifest["version"]
    repo = manifest["repo"]
    asset = manifest["assets"][key]
    dest = (destination or default_install_path(release, asset["binary"])).expanduser()

    if dest.is_file() and os.access(dest, os.X_OK):
        print(f"CLIProxyAPI v{release} already present at {dest}")
        return dest

    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="cli-proxy-", dir=dest.parent) as tmp:
        staging = Path(tmp)
        archive = archive_override
        if archive is None:
            archive = staging / asset["archive"]
            url = f"https://github.com/{repo}/releases/download/v{release}/{asset['archive']}"
            print(f"Downloading {url} ...")
            with urllib.request.urlopen(url, timeout=120) as source, archive.open("wb") as output:
                shutil.copyfileobj(source, output)

        actual_sha = sha256(archive)
        if actual_sha != asset["archive_sha256"]:
            raise SystemExit(
                f"Archive checksum mismatch for {asset['archive']}: "
                f"expected {asset['archive_sha256']}, got {actual_sha}"
            )

        binary = staging / asset["binary"]
        extract_binary(archive, asset["archive"], asset["binary"], binary)
        if platform.system() != "Windows":
            binary.chmod(0o755)
        binary.replace(dest)

    print(f"Installed CLIProxyAPI v{release} at {dest}")
    return dest


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "destination",
        nargs="?",
        type=Path,
        help="Optional target path for the installed binary",
    )
    parser.add_argument(
        "--archive",
        type=Path,
        help="Use a local cached release archive instead of downloading",
    )
    args = parser.parse_args()
    install_cliproxy(destination=args.destination, archive_override=args.archive)


if __name__ == "__main__":
    main()
