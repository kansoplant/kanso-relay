#!/usr/bin/env python3
"""Authenticated Relay REST transport for the Muse adapter.

The Bearer token is read per request from its mode-600 token
file and never reaches argv, logs or metrics. Used by the claim
flow (queue claim/ack, disposition report) and the lease renewer.
"""
import json
import pathlib
import stat
import sys
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import config  # noqa: E402


def make_req(url=None, token_path=None):
    base = (url or config.relay_url()).rstrip("/")
    token_file = token_path or config.token_file()

    def req(method, path, body=None):
        token = pathlib.Path(token_file).read_text(
            encoding="utf-8"
        ).strip()
        request = urllib.request.Request(
            base + path,
            method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
                "User-Agent": "muse-kanso-relay-adapter/2",
            },
        )
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.loads(response.read() or b"{}")

    return req


def check_token_file(token_path=None):
    """Refuse a token file readable by group/other or a symlink."""
    path = pathlib.Path(token_path or config.token_file()).expanduser()
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or info.st_mode & 0o077:
        raise PermissionError("token file must be a regular mode-600 file")
    return path

