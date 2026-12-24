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

Reply envelope ownership: a worker replying to assigned work does
not call this CLI with routing parameters. It supplies only reply
content and report kind to `claim_journal_ack.py complete`; the
hook-owned complete flow reads `_reply_route` from its journal and
calls `send_reply()` here, preserving recipient, origin and task.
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
# Fallback only on the server's explicit unknown-extension-key
# rejection for kanso.routing — never on a generic error that
# merely mentions extensions (that could duplicate a send).
EXTENSION_REJECTION = re.compile(
    r"unknown_extension_key|extension key kanso\.routing is not registered"
    r"|kanso\.routing.*not registered",
    re.I,
)
HANDLE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
TASK_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
MAX_TEXT_CHARS = 20000
REPLY_ROUTE_KEYS = {
    "to", "origin_chat_id", "task_id", "report_kind",
    "inbound_report_kind",
}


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
    if not HANDLE_RE.match(to or ""):
        raise ValueError("to_invalid")
    if not UUID_RE.match(origin_chat_id or ""):
        raise ValueError("origin_chat_id_invalid")
    if not TASK_RE.match(task_id or ""):
        raise ValueError("task_id_invalid")
    if report_kind not in REPORT_KINDS:
        raise ValueError("report_kind_invalid")
    if not isinstance(text, str) or not text or len(text) > MAX_TEXT_CHARS:
        raise ValueError("text_invalid")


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
        "idempotencyKey": validate_idempotency_key(idempotency_key),
    }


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


def _call_tool_text(result):
    """Text of a one-block CallToolResult, or None if malformed."""
    if not isinstance(result, dict):
        return None
    content = result.get("content")
    if not isinstance(content, list) or len(content) != 1:
        return None
    block = content[0]
    if not isinstance(block, dict) or block.get("type") != "text" \
            or not isinstance(block.get("text"), str):
        return None
    return block["text"]


def _result_payload(result):
    text = _call_tool_text(result)
    if text is None:
        return None
    try:
        payload = json.loads(text)
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None


def is_error_result(result):
    """Valid MCP error result, or the client's bounded local error."""
    if not isinstance(result, dict) or result.get("isError") is not True:
        return False
    if isinstance(result.get("error"), str) and result["error"]:
        return set(result) <= {"isError", "error", "exit_code"}
    payload = _result_payload(result)
    return bool(payload) \
        and isinstance(payload.get("code"), str) and payload["code"] \
        and isinstance(payload.get("message"), str) \
        and bool(payload["message"])


def is_success_result(result):
    """Strict send_message CallToolResult success shape.

    The Relay MCP contract returns one text block containing the
    SendMessageResponse JSON and omits isError (or sets it false).
    Only a live queued/delivered/acked message is proof that the
    reply was accepted; expired/dead_letter, unknown and missing
    statuses fail closed so completion and ACK never proceed.
    """
    if not isinstance(result, dict) or (
        "isError" in result and result["isError"] is not False
    ):
        return False
    payload = _result_payload(result)
    if not payload:
        return False
    try:
        uuid.UUID(str(payload.get("messageId")))
        uuid.UUID(str(payload.get("threadId")))
    except (ValueError, AttributeError, TypeError):
        return False
    return (
        payload.get("status") in ("queued", "delivered", "acked")
        and isinstance(payload.get("duplicate"), bool)
        and payload.get("contentFormat") in ("legacy_text", "canonical_v1")
        and (payload.get("contentSchemaVersion") is None
             or (isinstance(payload.get("contentSchemaVersion"), int)
                 and not isinstance(
                     payload.get("contentSchemaVersion"), bool)))
        and isinstance(payload.get("createdAt"), str)
        and bool(payload["createdAt"])
        and isinstance(payload.get("expiresAt"), str)
        and bool(payload["expiresAt"])
    )


def is_extension_rejection(result):
    if not is_error_result(result):
        return False
    return bool(EXTENSION_REJECTION.search(_call_tool_text(result) or ""))


def send(call, to, origin_chat_id, task_id, report_kind, text,
         idempotency_key=None):
    """call(args) -> MCP result dict. Returns {fallback, result}.

    Pass the claim output's _effect_idempotency_key so a crash
    replay of the same message dedupes downstream instead of
    sending twice.
    """
    validate_send(to, origin_chat_id, task_id, report_kind, text)
    key = validate_idempotency_key(idempotency_key)
    result = call(
        build_payload(to, origin_chat_id, task_id, report_kind, text,
                      idempotency_key=key)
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
               idempotency_key=None):
    """Send one hook-owned reply preserving the original envelope."""
    to, origin, task, kind = validate_reply_route(
        reply_route, report_kind)
    return send(
        call, to, origin, task, kind, text,
        idempotency_key=idempotency_key,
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
