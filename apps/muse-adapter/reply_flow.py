#!/usr/bin/env python3
"""Hook-owned reply envelope flow for assigned Relay work.

Boundary: the agent supplies only reply content and a semantic
report kind to `claim_journal_ack.py complete`. This module reads
the journaled reply target (originating thread plus optional
trusted reporting routing, ADR-0031), chooses canonical extensions
or the explicit-rejection legacy fallback, sets `replyToMessageId`
to the inbound message and reuses the per-message effect
idempotency key. Agent arguments never carry envelope fields, and
trust journaled at claim time can never be overridden here: an
untrusted slot refuses every reply.

Dual reader (one transitional version, no journal migration):
slots claimed by the old adapter hold only the legacy
`reply_route` shape {to, origin_chat_id, ...} and keep the old
sender-DM reply behaviour; new slots hold `reply_target` and
reply into the originating thread. The legacy shape is removed
only after confirming no old-shape claimed slots remain on
rolled-out machines.
"""
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import adapter_state as st  # noqa: E402
import config  # noqa: E402
import route as route_module  # noqa: E402
import send_routed  # noqa: E402

REPORT_KINDS = ("result", "confirmation", "urgent", "owner_decision")


def validate_reply_args(result_kind, reply_text, report_kind):
    if report_kind not in REPORT_KINDS:
        raise ValueError(f"report_kind must be one of {REPORT_KINDS}")
    if reply_text is not None and result_kind != "replied":
        raise ValueError("reply_text requires result_kind=replied")


def legacy_reply_route(msg, registry=None):
    """Pre-ADR-0031 reply route, for the dual reader only.

    Returns (route_dict, None), (None, warning), or (None, None)
    when the message carries no routing extension. The origin is
    deliberately NOT required to be known locally: it belongs to
    the sender, the reply recipient is that same sender, and the
    sender's adapter re-validates the origin on return. Trust is
    still required for that origin.
    """
    reg = registry if registry is not None \
        else route_module.load_registry()
    sender = route_module.sender_of(msg)
    extensions = msg.get("extensions")
    ext = (
        extensions.get("kanso.routing")
        if isinstance(extensions, dict) else None
    )
    if ext is None:
        return None, None
    clean, warning = route_module._validate_routing_shape(ext, sender)
    if not clean:
        return None, warning
    if not route_module._sender_trusted(
            sender, clean["origin_chat_id"], reg):
        return None, "routing_sender_untrusted"
    return {
        "to": sender,
        "origin_chat_id": clean["origin_chat_id"],
        "task_id": clean["task_id"],
        # A substantive reply is a result by default; the worker
        # may explicitly choose confirmation/urgent/owner_decision.
        "report_kind": "result",
        "inbound_report_kind": clean["report_kind"],
    }, None


def _default_sender():
    mcp_client = config.mcp_client()
    if not mcp_client:
        raise RuntimeError("reply_sender_not_configured")
    call = send_routed.make_call(mcp_client, config.token_file())

    def sender(target, text, kind, key, message_id):
        if isinstance(target, dict) and "thread_id" in target:
            return send_routed.send_thread_reply(
                call, target, text, report_kind=kind,
                idempotency_key=key, reply_to_message_id=message_id)
        return send_routed.send_reply(
            call, target, text, report_kind=kind,
            idempotency_key=key, reply_to_message_id=message_id)

    return sender


def perform_reply(slot, message_id, result_kind, reply_text,
                  report_kind, send_reply_fn=None):
    """Send the journaled-envelope reply, or return None.

    Raises before any completed journal event / ACK when the slot
    is untrusted, a reply is missing content, has no valid
    journaled target/legacy route, is not configured, or the send
    fails or lands terminal. Lease redelivery can then replay
    complete with the same effect idempotency key, so a crash
    after sending never produces a second reply.
    """
    if slot.get("trust") == "untrusted" or slot.get("disposition"):
        raise PermissionError("untrusted_sender_quarantined")
    if result_kind != "replied":
        return None
    if not isinstance(reply_text, str) or not reply_text.strip():
        raise ValueError("replied requires non-empty --reply-text")
    target = slot.get("reply_target")
    legacy = slot.get("reply_route")
    if target:
        # Journaled target must still be the exact trusted shape.
        send_routed.validate_reply_target(target, report_kind)
        envelope = target
    elif legacy:
        send_routed.validate_reply_route(legacy, report_kind)
        envelope = legacy
    else:
        raise ValueError("no journaled reply target")
    sender = send_reply_fn or _default_sender()
    outcome = sender(
        envelope, reply_text, report_kind,
        st.effect_key(message_id), message_id)
    if not isinstance(outcome, dict) \
            or not isinstance(outcome.get("fallback"), bool) \
            or not send_routed.is_success_result(outcome.get("result")):
        raise RuntimeError("routed_reply_failed")
    return outcome
