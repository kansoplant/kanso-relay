#!/usr/bin/env python3
"""Send a Relay message carrying kanso.routing routing metadata.

Usage:
  send_routed.py --to muse-tony --origin-chat-id <uuid> \
      --task-id <id> --report-kind result --text "..."

The receiving adapter routes the reply back to origin_chat_id (see
route.py); report_kind=confirmation is routed silent there. Sending
goes through the agent's MCP client (KANSO_RELAY_MCP_CLIENT, a
mcp_client.py-style CLI accepting
`--token-file <file> call-tool --name send_message --args <json>`)
because that is the path that carries envelope extensions.

If, and only if, the server rejects the extensions key itself (an
older Relay without kanso.routing registered), the message is resent
once as legacy text with an origin_chat_id marker that route.py also
understands, reported as fallback=true. Any other error is reported
without resending, so an ambiguous failure never duplicates a send.
--dry-run prints the payload and sends nothing.
"""
import argparse
import json
import pathlib
import re
import subprocess
import sys
import uuid

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import config  # noqa: E402

REPORT_KINDS = ("result", "confirmation", "urgent", "owner_decision")
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I
)
EXTENSION_REJECTION = re.compile(
    r"extension|kanso\.routing|unknown key|not registered", re.I
)


def build_payload(to, origin_chat_id, task_id, report_kind, text,
                  idempotency_key=None):
    return {
        "to": to,
        "schemaVersion": 1,
        "parts": [{"type": "text", "text": text}],
        "extensions": {
            "kanso.routing": {
                "origin_chat_id": origin_chat_id,
                "task_id": task_id,
                "report_kind": report_kind,
            }
        },
        "idempotencyKey": idempotency_key or str(uuid.uuid4()),
    }


def build_fallback_payload(to, origin_chat_id, task_id, report_kind, text):
    marker = (
        f"\norigin_chat_id={origin_chat_id} task_id={task_id} "
        f"report_kind={report_kind}"
    )
    return {
        "to": to,
        "text": text + marker,
        "idempotencyKey": str(uuid.uuid4()),
    }


def is_extension_rejection(result):
    if not isinstance(result, dict) or not result.get("isError"):
        return False
    return bool(EXTENSION_REJECTION.search(json.dumps(result)))


def send(call, to, origin_chat_id, task_id, report_kind, text):
    """call(args) -> MCP result dict. Returns {fallback, result}."""
    result = call(
        build_payload(to, origin_chat_id, task_id, report_kind, text)
    )
    if is_extension_rejection(result):
        fallback = call(
            build_fallback_payload(
                to, origin_chat_id, task_id, report_kind, text
            )
        )
        return {"fallback": True, "result": fallback}
    return {"fallback": False, "result": result}


def make_call(mcp_client, token_file):
    def call(args):
        run = subprocess.run(
            [
                "python3",
                str(mcp_client),
                "--token-file",
                str(token_file),
                "call-tool",
                "--name",
                "send_message",
                "--args",
                json.dumps(args),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        try:
            return json.loads(run.stdout)
        except ValueError:
            return {
                "isError": True,
                "raw": run.stdout[:500],
                "stderr": run.stderr[:500],
            }

    return call


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--to", required=True)
    parser.add_argument("--origin-chat-id", required=True)
    parser.add_argument("--task-id", required=True)
    parser.add_argument("--report-kind", default="result",
                        choices=REPORT_KINDS)
    parser.add_argument("--text", required=True)
    parser.add_argument("--mcp-client", default=None,
                        help="default: KANSO_RELAY_MCP_CLIENT")
    parser.add_argument("--token-file", default=None,
                        help="default: KANSO_RELAY_TOKEN_FILE")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    if not UUID_RE.match(args.origin_chat_id):
        parser.error("--origin-chat-id must be a UUID")
    if args.dry_run:
        print(json.dumps(
            build_payload(args.to, args.origin_chat_id, args.task_id,
                          args.report_kind, args.text),
            ensure_ascii=False,
        ))
        return 0
    mcp_client = (
        pathlib.Path(args.mcp_client).expanduser()
        if args.mcp_client
        else config.mcp_client()
    )
    if not mcp_client:
        parser.error(
            "set KANSO_RELAY_MCP_CLIENT or pass --mcp-client"
        )
    token_file = (
        pathlib.Path(args.token_file).expanduser()
        if args.token_file
        else config.token_file()
    )
    outcome = send(
        make_call(mcp_client, token_file),
        args.to,
        args.origin_chat_id,
        args.task_id,
        args.report_kind,
        args.text,
    )
    print(json.dumps(outcome, ensure_ascii=False))
    result = outcome["result"]
    return 1 if isinstance(result, dict) and result.get("isError") else 0


if __name__ == "__main__":
    sys.exit(main())
