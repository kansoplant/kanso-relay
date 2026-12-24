#!/usr/bin/env python3
"""Per-agent installer for the Muse adapter template.

One agent = one token file (mode 600, never read by dry-run,
never copied), one env file, one state dir (mode 700, journal
inside), one hook definition starting DISABLED, one wrapper
script pinning that agent's env file. Agents never share a token
file, env file or state dir; the installer refuses a token path
already referenced by another agent's env file.

Modes:
  --dry-run   Print the plan JSON. Writes nothing, reads no token
              content, makes no network call: no claim, no wake.
  --apply     Write files atomically, back up anything replaced,
              record an install manifest (paths + sha256 + prior
              state). Optional --verify-token does ONE GET /me
              (no claim/wake) and checks the handle matches.
  --rollback  Undo from the manifest: restore backups, remove
              created files, verify hashes, and KEEP the state
              dir/journal (dedupe record) untouched. Prints a
              verification report; exit 1 if anything mismatches.

Enabling is a separate owner decision; the definition starts
"disabled". Enable ONLY via the Muse hooks tool/UI
(hooks.enable), never by hand-editing "enabled": true — that
does not register with the runtime scheduler, so the hook
never polls (observed 2026-12-24). --verify-enabled then
proves poll-schedule registration plus a fresh hook log line;
the definition file alone is never proof of enablement.
"""
import argparse
import hashlib
import json
import os
import pathlib
import re
import stat
import sys
import time
import urllib.request

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import adapter_state as st  # noqa: E402

HANDLE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I
)


def paths_for(home, agent):
    home = pathlib.Path(home).expanduser()
    config_dir = home / ".config/kanso-relay" / agent
    state_dir = home / ".kanso-relay" / agent / "muse-adapter"
    return {
        "config_dir": config_dir,
        "env_file": config_dir / "muse-adapter.env",
        "manifest": config_dir / "install-manifest.json",
        "state_dir": state_dir,
        "registry": state_dir / "registry.json",
        "wrapper": home / "hooks/scripts" / f"kanso-relay-hook-v2-{agent}.sh",
        "definition": home / "hooks/definitions"
        / f"kanso-relay-hook-v2-{agent}.json",
        "poll_schedule": home / "hooks/runtime/poll-schedule"
        / f"kanso-relay-hook-v2-{agent}.json",
        "hook_log": home / "hooks/logs"
        / f"kanso-relay-hook-v2-{agent}.jsonl",
    }


def check_token(token_file):
    """Stat-only checks. Returns a bounded problem code or None."""
    path = pathlib.Path(token_file).expanduser()
    try:
        info = path.lstat()
    except OSError:
        return "token_file_missing"
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        return "token_file_not_regular"
    if info.st_mode & 0o077:
        return "token_file_mode_not_600"
    if info.st_uid != os.getuid():
        return "token_file_not_owned"
    return None


def token_shared_with_other_agent(home, agent, token_file):
    """True if another agent's env file references this token path."""
    root = pathlib.Path(home).expanduser() / ".config/kanso-relay"
    target = str(pathlib.Path(token_file).expanduser())
    if not root.exists():
        return False
    for env in root.glob("*/muse-adapter.env"):
        if env.parent.name == agent:
            continue
        try:
            lines = env.read_text(encoding="utf-8").splitlines()
        except OSError:
            continue
        for line in lines:
            if line.startswith("KANSO_RELAY_TOKEN_FILE="):
                other = line.split("=", 1)[1].strip().strip("\"'")
                if str(pathlib.Path(other).expanduser()) == target:
                    return True
    return False


def build_plan(home, agent, adapter_dir, token_file, url, main_chat_id,
               mcp_client=None):
    paths = paths_for(home, agent)
    problem = check_token(token_file)
    if token_shared_with_other_agent(home, agent, token_file):
        problem = problem or "token_file_shared_with_other_agent"
    # Default: the standard client shipped in this template, as an
    # absolute path, so hook-owned replies work without each agent
    # locating a client. --mcp-client overrides it explicitly.
    client = (
        pathlib.Path(mcp_client).expanduser() if mcp_client
        else pathlib.Path(adapter_dir).expanduser() / "mcp_client.py"
    )
    env_text = "\n".join([
        f"KANSO_ADAPTER_AGENT={agent}",
        f"KANSO_RELAY_URL={url}",
        f"KANSO_RELAY_TOKEN_FILE={pathlib.Path(token_file).expanduser()}",
        f"KANSO_ADAPTER_STATE_DIR={paths['state_dir']}",
        f"KANSO_MAIN_CHAT_ID={main_chat_id}",
        f"KANSO_ROUTING_REGISTRY={paths['registry']}",
        f"KANSO_RELAY_MCP_CLIENT={client}",
        ""])
    registry = {
        "main_chat_id": main_chat_id,
        "trusted_senders": [],
        "trusted_origins": [],
        "trusted_confirmation_senders": [],
        "routes": [],
        "outbound_origins": [],
    }
    wrapper = (
        "#!/usr/bin/env bash\n"
        f'export KANSO_ADAPTER_ENV_FILE="{paths["env_file"]}"\n'
        f'exec bash "{pathlib.Path(adapter_dir).expanduser()}/hook-v2.sh"\n'
    )
    template = json.loads(
        (pathlib.Path(adapter_dir).expanduser()
         / "kanso-relay-hook-v2.json").read_text(encoding="utf-8")
    )
    template["id"] = f"kanso-relay-hook-v2-{agent}"
    template["enabled"] = False
    template["script_path"] = str(paths["wrapper"])
    template["prompt"] = template["prompt"].replace(
        "<ADAPTER_DIR>", str(pathlib.Path(adapter_dir).expanduser())
    )
    files = [
        (paths["env_file"], env_text, 0o600),
        (paths["registry"], json.dumps(registry, indent=2) + "\n", 0o600),
        (paths["wrapper"], wrapper, 0o700),
        (paths["definition"], json.dumps(template) + "\n", 0o600),
    ]
    return paths, files, problem


def _sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def _write_atomic(path, text, mode):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(text)
        handle.flush()
        os.fsync(handle.fileno())
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def apply_plan(paths, files):
    entries = []
    for path, text, mode in files:
        prior = None
        if path.exists():
            prior_text = path.read_text(encoding="utf-8")
            backup = path.with_name(path.name + ".pre-install.bak")
            _write_atomic(backup, prior_text, 0o600)
            prior = {"backup": str(backup), "sha256": _sha(prior_text)}
        _write_atomic(path, text, mode)
        entries.append({"path": str(path), "sha256": _sha(text),
                        "mode": oct(mode), "prior": prior})
    paths["state_dir"].mkdir(parents=True, exist_ok=True)
    os.chmod(paths["state_dir"], 0o700)
    manifest = {"agent_files": entries, "state_dir": str(paths["state_dir"]),
                "installed_ms": st.now_ms(), "enabled": False}
    _write_atomic(paths["manifest"], json.dumps(manifest, indent=2) + "\n",
                  0o600)
    return manifest


def rollback(paths):
    manifest = json.loads(paths["manifest"].read_text(encoding="utf-8"))
    report = {"restored": [], "removed": [], "mismatches": [],
              "journal_preserved": (paths["state_dir"] / "journal.jsonl").exists()}
    for entry in manifest["agent_files"]:
        path = pathlib.Path(entry["path"])
        if entry["prior"]:
            backup = pathlib.Path(entry["prior"]["backup"])
            text = backup.read_text(encoding="utf-8")
            _write_atomic(path, text, 0o600)
            if _sha(path.read_text(encoding="utf-8")) != entry["prior"]["sha256"]:
                report["mismatches"].append(str(path))
            else:
                report["restored"].append(str(path))
            backup.unlink(missing_ok=True)
        else:
            path.unlink(missing_ok=True)
            if path.exists():
                report["mismatches"].append(str(path))
            else:
                report["removed"].append(str(path))
    # State dir + journal are never deleted by rollback.
    report["verified"] = not report["mismatches"]
    return report


ENABLE_REQUIRED_ACTION = (
    "Enable via the Muse hooks tool/UI (hooks.enable), never by "
    "hand-editing enabled:true. If the definition already says "
    "enabled but the scheduler has no poll-schedule entry or no "
    "fresh log line, disable then re-enable via the hooks tool "
    "to force scheduler re-registration, then re-run "
    "--verify-enabled. Do not conclude enablement from the "
    "definition file alone."
)


def _read_json(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _last_log_started_ms(path):
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return None
    for line in reversed(lines[-50:]):
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        if isinstance(entry, dict) and isinstance(
                entry.get("started_at_ms"), int):
            return entry["started_at_ms"]
    return None


def verify_enabled(paths, wait_secs=0, now_ms=st.now_ms,
                   sleep=time.sleep):
    """Prove scheduler registration + a fresh real hook run.

    Pass: definition enabled, poll-schedule entry matching the
    definition update, current schedule time, and a hook log
    line started at/after enable and still fresh. Waits up to
    wait_secs for the first scheduled poll/log.
    """
    deadline = now_ms() + max(0, wait_secs) * 1000
    while True:
        problems = []
        definition = _read_json(paths["definition"])
        if definition is None:
            problems.append("definition_missing_or_invalid")
            definition = {}
        if definition.get("enabled") is not True:
            problems.append("definition_not_enabled")
        updated = definition.get("updated_at_ms")
        if not isinstance(updated, int):
            problems.append("definition_updated_at_missing")
        interval = definition.get("poll_interval_secs")
        interval_ms = interval * 1000 if isinstance(interval, int) \
            and interval > 0 else 15_000
        schedule = _read_json(paths["poll_schedule"])
        if schedule is None:
            problems.append("poll_schedule_not_registered")
            schedule = {}
        elif isinstance(updated, int) and schedule.get(
                "definition_updated_at_ms") != updated:
            problems.append("poll_schedule_stale_definition")
        scheduled = schedule.get("scheduled_at_ms")
        if not isinstance(scheduled, int) or abs(
                scheduled - now_ms()) > 2 * interval_ms + 30_000:
            problems.append("poll_schedule_not_current")
        last_log = _last_log_started_ms(paths["hook_log"])
        if last_log is None:
            problems.append("hook_log_missing")
        elif isinstance(updated, int) and last_log < updated:
            problems.append("hook_log_before_enable")
        elif now_ms() - last_log > 3 * interval_ms + 30_000:
            problems.append("hook_log_stale")
        report = {
            "verified": not problems,
            "problems": problems,
            "definition_enabled": definition.get("enabled") is True,
            "poll_schedule_registered": schedule is not None
            and "poll_schedule_not_registered" not in problems,
            "last_log_started_at_ms": last_log,
            "required_action": ENABLE_REQUIRED_ACTION,
        }
        if report["verified"] or now_ms() >= deadline:
            return report
        sleep(min(1.0, max(0.0, (deadline - now_ms()) / 1000)))


def verify_token(url, token_file, agent, opener=urllib.request.urlopen):
    """One GET /me; checks handle. No claim, no wake, no queue read."""
    token = pathlib.Path(token_file).expanduser().read_text(
        encoding="utf-8").strip()
    request = urllib.request.Request(
        url.rstrip("/") + "/me",
        headers={"Authorization": f"Bearer {token}",
                 "User-Agent": "muse-kanso-relay-adapter/2"},
    )
    with opener(request, timeout=10) as response:
        me = json.loads(response.read() or b"{}")
    return {"handle_matches": me.get("handle") == agent,
            "scope": me.get("scope") if me.get("scope") in
            ("messaging", "admin") else "unknown"}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agent", required=True)
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--url", default="http://localhost:3000")
    parser.add_argument("--main-chat-id", required=True)
    parser.add_argument("--mcp-client", default=None,
                        help="MCP client CLI (default: mcp_client.py in --adapter-dir)")
    parser.add_argument("--adapter-dir",
                        default=str(pathlib.Path(__file__).resolve().parent))
    parser.add_argument("--home", default=str(pathlib.Path.home()))
    parser.add_argument("--verify-token", action="store_true")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--dry-run", action="store_true")
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--rollback", action="store_true")
    mode.add_argument("--verify-enabled", action="store_true",
                      help="prove scheduler registration + fresh log")
    parser.add_argument("--wait-secs", type=int, default=60,
                        help="--verify-enabled wait for first poll")
    args = parser.parse_args(argv)
    if not HANDLE_RE.match(args.agent) or not UUID_RE.match(args.main_chat_id):
        parser.error("agent handle or main-chat-id invalid")
    paths, files, problem = build_plan(
        args.home, args.agent, args.adapter_dir, args.token_file,
        args.url, args.main_chat_id, mcp_client=args.mcp_client,
    )
    if args.rollback:
        report = rollback(paths)
        print(json.dumps({"mode": "rollback", **report}, indent=2))
        return 0 if report["verified"] else 1
    if args.verify_enabled:
        report = verify_enabled(paths, wait_secs=args.wait_secs)
        print(json.dumps(
            {"mode": "verify_enabled", **report}, indent=2))
        return 0 if report["verified"] else 1
    plan = {
        "mode": "dry_run" if args.dry_run else "apply",
        "agent": args.agent,
        "token_problem": problem,
        "files": [str(p) for p, _, _ in files],
        "state_dir": str(paths["state_dir"]),
        "definition_enabled": False,
        "scheduler_registered": False,
        "enable_required_action": ENABLE_REQUIRED_ACTION,
        "network_calls": 0,
        "claim_or_wake": False,
    }
    if problem:
        print(json.dumps(plan, indent=2))
        return 1
    if args.dry_run:
        print(json.dumps(plan, indent=2))
        return 0
    if args.verify_token:
        check = verify_token(args.url, args.token_file, args.agent)
        plan["token_check"] = check
        plan["network_calls"] = 1
        if not check["handle_matches"]:
            print(json.dumps(plan, indent=2))
            return 1
    apply_plan(paths, files)
    plan["manifest"] = str(paths["manifest"])
    print(json.dumps(plan, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
