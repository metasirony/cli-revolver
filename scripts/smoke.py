#!/usr/bin/env python3
"""Smoke test for a running Revolver instance."""

from __future__ import annotations

import json
import os
import sys
import urllib.request
import uuid
from pathlib import Path


def resolve_api_key() -> str:
    if os.environ.get("REVOLVER_API_KEY"):
        return os.environ["REVOLVER_API_KEY"].strip()
    cfg_dir = Path(os.environ.get("CLIPROXY_CONFIG_DIR", Path.home() / ".config" / "cli-proxy"))
    key_file = cfg_dir / "api-key"
    if key_file.is_file():
        return key_file.read_text(encoding="utf-8").strip()
    legacy = Path.home() / ".codex-t3" / "cliproxy" / "auth.json"
    if legacy.is_file():
        return json.loads(legacy.read_text(encoding="utf-8"))["OPENAI_API_KEY"]
    raise SystemExit("API key not found. Set REVOLVER_API_KEY or run cli-revolver.py install.")


def call(path: str, api_key: str, body: dict | None = None, session: str | None = None):
    host = os.environ.get("REVOLVER_HOST", "127.0.0.1")
    port = os.environ.get("REVOLVER_PORT", "18317")
    headers = {"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"}
    if session:
        headers["session_id"] = session
    req = urllib.request.Request(
        f"http://{host}:{port}{path}",
        headers=headers,
        data=json.dumps(body).encode() if body is not None else None,
    )
    return urllib.request.urlopen(req, timeout=75)


def main() -> None:
    api_key = resolve_api_key()
    with call("/health", api_key) as resp:
        print(json.load(resp))

    if "--live" in sys.argv:
        model = os.environ.get("REVOLVER_TEST_MODEL", "gpt-5.3-codex")
        session = str(uuid.uuid4())
        for stream in (False, True):
            body = {"model": model, "input": "Reply only OK", "stream": stream}
            with call("/v1/responses", api_key, body, session) as resp:
                if stream:
                    events = [json.loads(line[6:]) for line in resp if line.startswith(b"data: {")]
                    assert any(x.get("type") == "response.completed" for x in events)
                    assert any("OK" in x.get("delta", "") for x in events)
                else:
                    data = json.load(resp)
                    assert data.get("status") == "completed"
                    assert any(
                        "OK" in c.get("text", "")
                        for o in data.get("output", [])
                        for c in o.get("content", [])
                    )
                print("OK", stream)


if __name__ == "__main__":
    main()
