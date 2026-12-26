#!/usr/bin/env python3
"""Strict MCP CallToolResult validation for adapter sends.

Only a live queued/delivered/acked message in the exact Relay
`send_message` success shape proves a reply was accepted;
expired/dead_letter, unknown or missing statuses fail closed so
completion and ACK never proceed on a terminal replay. The legacy
fallback triggers only on the server's explicit
unknown-extension-key rejection for kanso.routing — never on a
generic error that merely mentions extensions, which could
duplicate a send.
"""
import json
import re
import uuid

# Fallback only on the server's explicit unknown-extension-key
# rejection for kanso.routing — never on a generic error that
# merely mentions extensions (that could duplicate a send).
EXTENSION_REJECTION = re.compile(
    r"unknown_extension_key|extension key kanso\.routing is not registered"
    r"|kanso\.routing.*not registered",
    re.I,
)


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

