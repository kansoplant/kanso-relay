#!/usr/bin/env python3
"""Hook-owned reply envelope flow for assigned Relay work.

Boundary: the agent supplies only reply content and a semantic
report kind to `claim_journal_ack.py complete`. This module reads
the journaled reply route (recipient, origin_chat_id, task_id),
chooses canonical extensions or the explicit-rejection legacy
fallback, and reuses the message effect idempotency key. Agent
arguments never carry routing envelope fields.
"""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import adapter_state as st  # noqa: E402
import config  # noqa: E402

REPORT_KINDS = ("result", "confirmation", "urgent", "owner_decision")


def validate_reply_args(result_kind, reply_text, report_kind):
    if report_kind not in REPORT_KINDS:
        raise ValueError(f"report_kind must be one of {REPORT_KINDS}")
    if reply_text is not None and result_kind != "replied":
        raise ValueError("reply_text requires result_kind=replied")


def _default_sender():
    import send_routed

    mcp_client = config.mcp_client()
    if not mcp_client:
        raise RuntimeError("reply_sender_not_configured")
    call = send_routed.make_call(mcp_client, config.token_file())
    return lambda route, text, kind, key: send_routed.send_reply(
        call, route, text, report_kind=kind, idempotency_key=key)


def perform_reply(slot, message_id, result_kind, reply_text,
                  report_kind, send_reply_fn=None):
    """Send the journaled-envelope reply, or return None.

    Raises before any completed journal event / ACK when a routed
    reply is missing content, has no trusted route, is not
    configured, or the send fails. Lease redelivery can then
    replay complete with the same effect idempotency key.
    """
    reply_route = slot.get("reply_route")
    if result_kind == "replied" and reply_route and not reply_text:
        raise ValueError("routed reply requires --reply-text")
    if reply_text is None:
        return None
    if not reply_route:
        raise ValueError("no trusted reply route journaled")
    sender = send_reply_fn or _default_sender()
    outcome = sender(
        reply_route, reply_text, report_kind, st.effect_key(message_id))
    result = (outcome or {}).get("result") \
        if isinstance(outcome, dict) else None
    if not isinstance(outcome, dict) or (
        isinstance(result, dict) and result.get("isError")
    ):
        raise RuntimeError("routed_reply_failed")
    return outcome
