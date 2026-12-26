#!/usr/bin/env python3
"""Send Relay messages carrying kanso.routing metadata, and the
hook-owned thread replies of ADR-0031.

Originating side: `send_routed.py --to <handle> --origin-chat-id
<uuid> --task-id <id> --report-kind result --text "..."` assigns
routed work through the agent's MCP client
(KANSO_RELAY_MCP_CLIENT, a mcp_client.py-style CLI), the path that
carries envelope extensions. --dry-run prints the payload only.

Reply side: a worker never calls this CLI with routing parameters.
It supplies only reply content and report kind to
`claim_journal_ack.py complete`; the hook reads the journaled
reply target and calls `send_thread_reply()` here, addressing
`thread:<thread_id>` (the exact originating DM/group thread,
legacy included), carrying kanso.routing extensions only when the
target journaled trusted routing, and setting `replyToMessageId`
to the inbound message. Slots claimed by the old adapter hold the
legacy reply-route shape instead; `send_reply()` is the dual
reader for that one transitional version and replies to the
sender DM as before.

Fallback: only on the server's explicit unknown-extension-key
rejection is the message resent once as legacy text with an
origin_chat_id marker, same idempotency key, fallback=true; that
path may lose `replyToMessageId`. Any other error is reported
without resending, so an ambiguous failure never duplicates.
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
from mcp_result import (  # noqa: E402,F401
    is_error_result, is_extension_rejection, is_success_result,
)

REPORT_KINDS = ("result", "confirmation", "urgent", "owner_decision")
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I
)
HANDLE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
TASK_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
MAX_TEXT_CHARS = 20000
REPLY_ROUTE_KEYS = {
    "to", "origin_chat_id", "task_id", "report_kind",
    "inbound_report_kind",
}
REPLY_TARGET_KEYS = {"thread_id", "thread_kind", "routing"}
ROUTING_KEYS = {"origin_chat_id", "task_id", "inbound_report_kind"}


def validate_idempotency_key(key):
    """Relay MCP requires idempotencyKey to be a UUID."""
    if key is None:
        return str(uuid.uuid4())
    try:
        return str(uuid.UUID(str(key)))
    except (ValueError, AttributeError, TypeError):
        raise ValueError("idempotency_key_not_uuid")


def validate_send(to, origin_chat_id, task_id, report_kind, text):
    """Strict local validation; raises ValueError with a code."""
    if not HANDLE_RE.match(to or "") and not (
            isinstance(to, str) and to.startswith("thread:")
            and UUID_RE.match(to[len("thread:"):])): 
        raise ValueError("to_invalid")
    if not UUID_RE.match(origin_chat_id or ""):
        raise ValueError("origin_chat_id_invalid")
    if not TASK_RE.match(task_id or ""):
        raise ValueError("task_id_invalid")
    if report_kind not in REPORT_KINDS:
        raise ValueError("report_kind_invalid")
    if not isinstance(text, str) or not text or len(text) > MAX_TEXT_CHARS:
        raise ValueError("text_invalid")


def _reply_to(value):
    if value is None:
        return None
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, AttributeError, TypeError):
        raise ValueError("reply_to_message_id_invalid")


def build_payload(to, origin_chat_id, task_id, report_kind, text,
                  idempotency_key=None, reply_to_message_id=None):
    payload = {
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
        "idempotencyKey": validate_idempotency_key(idempotency_key),
    }
    if _reply_to(reply_to_message_id):
        payload["replyToMessageId"] = _reply_to(reply_to_message_id)
    return payload


def build_plain_payload(to, text, idempotency_key=None,
                        reply_to_message_id=None):
    """Canonical parts, no extensions (legacy/no-routing reply)."""
    if not isinstance(text, str) or not text \
            or len(text) > MAX_TEXT_CHARS:
        raise ValueError("text_invalid")
    payload = {
        "to": to,
        "schemaVersion": 1,
        "parts": [{"type": "text", "text": text}],
        "idempotencyKey": validate_idempotency_key(idempotency_key),
    }
    if _reply_to(reply_to_message_id):
        payload["replyToMessageId"] = _reply_to(reply_to_message_id)
    return payload


def build_fallback_payload(to, origin_chat_id, task_id, report_kind, text,
                           idempotency_key=None):
    marker = (
        f"\norigin_chat_id={origin_chat_id} task_id={task_id} "
        f"report_kind={report_kind}"
    )
    return {
        "to": to,
        "text": text + marker,
        # Same key as the rejected attempt: the extension send was
        # refused before acceptance, and reusing the key can only
        # dedupe, never duplicate.
        "idempotencyKey": validate_idempotency_key(idempotency_key),
    }



def send(call, to, origin_chat_id, task_id, report_kind, text,
         idempotency_key=None, reply_to_message_id=None):
    """call(args) -> MCP result dict. Returns {fallback, result}.

    Pass the claim output's _effect_idempotency_key so a crash
    replay of the same message dedupes downstream instead of
    sending twice.
    """
    validate_send(to, origin_chat_id, task_id, report_kind, text)
    key = validate_idempotency_key(idempotency_key)
    result = call(
        build_payload(to, origin_chat_id, task_id, report_kind, text,
                      idempotency_key=key,
                      reply_to_message_id=reply_to_message_id)
    )
    if is_extension_rejection(result):
        fallback = call(
            build_fallback_payload(
                to, origin_chat_id, task_id, report_kind, text,
                idempotency_key=key,
            )
        )
        return {"fallback": True, "result": fallback}
    return {"fallback": False, "result": result}


def validate_reply_route(reply_route, report_kind=None):
    """Validate a journal-owned reply route; return send fields.

    The agent may choose only the semantic report kind. Recipient,
    origin and task come from the hook journal and are never taken
    from agent-supplied complete arguments.
    """
    if not isinstance(reply_route, dict) or set(reply_route) != REPLY_ROUTE_KEYS:
        raise ValueError("reply_route_invalid")
    kind = report_kind or reply_route.get("report_kind")
    if reply_route.get("inbound_report_kind") not in REPORT_KINDS:
        raise ValueError("reply_route_invalid")
    validate_send(
        reply_route.get("to"), reply_route.get("origin_chat_id"),
        reply_route.get("task_id"), kind, "reply",
    )
    return (
        reply_route["to"], reply_route["origin_chat_id"],
        reply_route["task_id"], kind,
    )


def send_reply(call, reply_route, text, report_kind=None,
               idempotency_key=None, reply_to_message_id=None):
    """Legacy dual reader: reply to the sender DM as before."""
    to, origin, task, kind = validate_reply_route(
        reply_route, report_kind)
    return send(
        call, to, origin, task, kind, text,
        idempotency_key=idempotency_key,
        reply_to_message_id=reply_to_message_id,
    )


def validate_reply_target(target, report_kind="result"):
    """Validate a journaled reply target; return send fields.

    Exact shape only: a malformed journal target can never
    complete as a reply. Routing, when present, was journaled
    only for strict-shaped metadata from a trusted sender.
    """
    if not isinstance(target, dict) \
            or set(target) != REPLY_TARGET_KEYS:
        raise ValueError("reply_target_invalid")
    thread_id = target.get("thread_id")
    if not isinstance(thread_id, str) \
            or not UUID_RE.match(thread_id):
        raise ValueError("reply_target_invalid")
    if target.get("thread_kind") not in ("dm", "group", None):
        raise ValueError("reply_target_invalid")
    if report_kind not in REPORT_KINDS:
        raise ValueError("report_kind_invalid")
    routing = target.get("routing")
    if routing is None:
        return thread_id, None, None, report_kind
    if not isinstance(routing, dict) or set(routing) != ROUTING_KEYS \
            or routing.get("inbound_report_kind") not in REPORT_KINDS:
        raise ValueError("reply_target_invalid")
    # "thread" is a shape-valid placeholder recipient: the real
    # destination is thread:<thread_id>, validated above.
    validate_send(
        "thread", routing.get("origin_chat_id"),
        routing.get("task_id"), report_kind, "reply",
    )
    return (thread_id, routing["origin_chat_id"],
            routing["task_id"], report_kind)


def send_thread_reply(call, target, text, report_kind="result",
                      idempotency_key=None, reply_to_message_id=None):
    """Reply into the exact originating thread (ADR-0031).

    `thread:<thread_id>` for DM and group alike, never the sender
    handle find-or-create DM. Trusted routing rides along as
    kanso.routing extensions; without it the reply is canonical
    parts with no extensions. Every reply sets replyToMessageId;
    only the explicit extension-rejection legacy fallback may
    lose it.
    """
    thread_id, origin, task, kind = validate_reply_target(
        target, report_kind)
    to = f"thread:{thread_id}"
    key = validate_idempotency_key(idempotency_key)
    if origin is None:
        result = call(build_plain_payload(
            to, text, idempotency_key=key,
            reply_to_message_id=reply_to_message_id))
        return {"fallback": False, "result": result}
    return send(
        call, to, origin, task, kind, text,
        idempotency_key=key,
        reply_to_message_id=reply_to_message_id,
    )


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
            result = json.loads(run.stdout)
        except ValueError:
            return {"isError": True, "error": "mcp_client_unparseable",
                    "exit_code": run.returncode}
        if run.returncode != 0:
            # A valid isError result is preserved so the explicit
            # extension-rejection fallback can still run; a
            # success-looking payload on a failed process is not
            # proof of acceptance.
            if is_error_result(result):
                return result
            return {"isError": True, "error": "mcp_client_failed",
                    "exit_code": run.returncode}
        if not is_success_result(result):
            return {"isError": True,
                    "error": "mcp_client_invalid_result",
                    "exit_code": run.returncode}
        return result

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
    parser.add_argument("--idempotency-key", default=None,
                        help="effect key from claim output")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    try:
        validate_send(args.to, args.origin_chat_id, args.task_id,
                      args.report_kind, args.text)
        validate_idempotency_key(args.idempotency_key)
    except ValueError as error:
        parser.error(str(error))
    if args.dry_run:
        print(json.dumps(
            build_payload(args.to, args.origin_chat_id, args.task_id,
                          args.report_kind, args.text,
                          idempotency_key=args.idempotency_key),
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
        idempotency_key=args.idempotency_key,
    )
    print(json.dumps(outcome, ensure_ascii=False))
    return 0 if is_success_result(outcome["result"]) else 1


if __name__ == "__main__":
    sys.exit(main())
