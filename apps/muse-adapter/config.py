#!/usr/bin/env python3
"""Shared configuration for the Muse adapter template.

Configuration comes from the process environment first, then from an
optional owner-owned env file (default
~/.config/kanso-relay/muse-adapter.env) so a hook definition, which
cannot carry environment variables, and the worker it wakes resolve
the same values. Only whitelisted keys are read from the env file and
it is parsed as plain KEY=VALUE lines, never executed. The Relay
token itself never lives in the env file: it stays in its own
mode-600 token file (KANSO_RELAY_TOKEN_FILE).
"""
import os
import pathlib

WHITELIST = (
    "KANSO_ADAPTER_AGENT",
    "KANSO_RELAY_URL",
    "KANSO_RELAY_TOKEN_FILE",
    "KANSO_ADAPTER_STATE_DIR",
    "KANSO_MAIN_CHAT_ID",
    "KANSO_ROUTING_REGISTRY",
    "KANSO_RELAY_MCP_CLIENT",
    "KANSO_HOOK_COALESCE_SECS",
    "KANSO_HOOK_BUSY_TTL_SECS",
    "KANSO_HOOK_QUEUE_LIMIT",
    "KANSO_HOOK_CURL_TIMEOUT_SECS",
    "KANSO_RENEW_INTERVAL_SECS",
    "KANSO_RENEW_MAX",
    "KANSO_PROGRESS_TTL_SECS",
    "KANSO_CLAIM_MAX_BATCHES",
    "KANSO_JOURNAL_RETENTION_DAYS",
    "KANSO_JOURNAL_MAX_COMPLETED",
    "KANSO_JOURNAL_COMPACT_LINES",
    "KANSO_JOURNAL_COMPACT_BYTES",
)

DEFAULT_ENV_FILE = pathlib.Path.home() / ".config/kanso-relay/muse-adapter.env"


def load_env_file(path=None):
    """Return whitelisted KEY=VALUE pairs from the env file, if present."""
    env_file = pathlib.Path(
        path or os.environ.get("KANSO_ADAPTER_ENV_FILE") or DEFAULT_ENV_FILE
    ).expanduser()
    values = {}
    try:
        lines = env_file.read_text(encoding="utf-8").splitlines()
    except OSError:
        return values
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        key = key.strip()
        if key in WHITELIST:
            values[key] = value.strip().strip('"').strip("'")
    return values


def get(name, default=None):
    """Environment wins over the env file; empty string means unset."""
    value = os.environ.get(name)
    if value:
        return value
    value = load_env_file().get(name)
    return value if value else default


def relay_url():
    return get("KANSO_RELAY_URL", "http://localhost:3000").rstrip("/")


def token_file():
    return pathlib.Path(
        get("KANSO_RELAY_TOKEN_FILE", "~/.config/kanso-relay/token")
    ).expanduser()


def state_dir():
    """Per-agent adapter state: hook state, busy marker, journal, metrics."""
    return pathlib.Path(
        get("KANSO_ADAPTER_STATE_DIR", "~/.kanso-relay/muse-adapter")
    ).expanduser()


def main_chat_id():
    return get("KANSO_MAIN_CHAT_ID")


def registry_path():
    configured = get("KANSO_ROUTING_REGISTRY")
    if configured:
        return pathlib.Path(configured).expanduser()
    return state_dir() / "registry.json"


def mcp_client():
    """Configured MCP client, else the standard client shipped
    beside this file in the template (absolute path, so agents
    never have to locate it themselves)."""
    configured = get("KANSO_RELAY_MCP_CLIENT")
    if configured:
        return pathlib.Path(configured).expanduser()
    return pathlib.Path(__file__).resolve().parent / "mcp_client.py"


def agent_handle():
    return get("KANSO_ADAPTER_AGENT")


def _bounded_int(name, default, low, high):
    try:
        value = int(get(name, str(default)))
    except (TypeError, ValueError):
        return default
    return max(low, min(high, value))


def renew_interval_secs():
    # Lease is 300 s; renew well inside it, never in a tight loop.
    return _bounded_int("KANSO_RENEW_INTERVAL_SECS", 100, 10, 240)


def renew_max():
    # Server caps renewals at 10 per claim; stay one under it.
    return _bounded_int("KANSO_RENEW_MAX", 9, 0, 9)


def progress_ttl_secs():
    # No worker progress for this long: stop renewing, let the
    # lease expire and the batch redeliver (fail-safe, bounded).
    return _bounded_int("KANSO_PROGRESS_TTL_SECS", 1200, 60, 3300)


def claim_max_batches():
    # Drain bound per worker run: recheck/claim at most this many.
    return _bounded_int("KANSO_CLAIM_MAX_BATCHES", 5, 1, 20)


def journal_retention_ms():
    # Completed tombstones bound dedupe; keep a finite window.
    days = _bounded_int("KANSO_JOURNAL_RETENTION_DAYS", 30, 1, 365)
    return days * 24 * 60 * 60 * 1000


def journal_max_completed():
    return _bounded_int("KANSO_JOURNAL_MAX_COMPLETED", 1000, 0, 100000)


def journal_compact_lines():
    return _bounded_int("KANSO_JOURNAL_COMPACT_LINES", 2000, 1, 1000000)


def journal_compact_bytes():
    return _bounded_int(
        "KANSO_JOURNAL_COMPACT_BYTES", 8388608, 1024, 67108864)
