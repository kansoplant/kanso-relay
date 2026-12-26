#!/usr/bin/env python3
"""Quarantine/reject disposition for untrusted senders (ADR-0031).

Trust is derived at claim time in route.py from the authenticated
sender against this machine's local trusted-sender list (registry
`trusted_senders` / `trusted_origins` — the receiving agent's
security settings; `trusted_confirmation_senders` only silences
bare confirmations and never grants work trust). Routing metadata never creates trust and the worker
cannot override it: `complete` takes no trust argument and refuses
every result kind for a journaled untrusted slot.

An untrusted message is never handed to the worker, never answered
and never delivered into a private route, main or any local chat.
It follows the same process-then-ACK order as ordinary work
(ADR-0029, no early-ACK exception):

1. claim, then fsync a metadata-only claim record (no body, parts,
   attachments or routing content) — that fsync alone never ACKs;
2. perform the disposition: report it metadata-only to Relay
   (`POST /messages/:id/disposition`, recipient identity derived
   from the token, idempotent per message+recipient) so Monitor
   can label it for authorised viewers;
3. fsync the durable terminal `completed` record carrying the
   disposition and Relay's recording confirmation;
4. only then ACK (done by the claim flow after this returns).

Failure at step 2 or 3 raises, records no terminal result and
ACKs nothing; lease expiry redelivers and the disposition is
retried under the same idempotent key, so Monitor never gains a
duplicate label. The terminal record compacts into a content-free
tombstone under the ADR-0029 retention bound (30 days / newest
1,000 by default); non-terminal records are never retention-pruned
while redelivery can still occur.
"""
import pathlib
import re
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import adapter_state as st  # noqa: E402
import config  # noqa: E402
from route import HANDLE_RE, sender_of  # noqa: E402

DISPOSITIONS = ("quarantined", "rejected")
REASON_CODE = "untrusted_sender"
_UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)


def _uuid(value):
    return (
        value.lower()
        if isinstance(value, str) and _UUID_RE.match(value.lower())
        else None
    )


def quarantine_metadata(message, disposition="quarantined",
                        recipient=None):
    """Minimal server-stamped metadata; never message content."""
    if disposition not in DISPOSITIONS:
        raise ValueError("disposition_invalid")
    sender = sender_of(message)
    kind = message.get("threadKind")
    return {
        "message_id": message.get("id"),
        "thread_id": _uuid(message.get("threadId")),
        "thread_kind": kind if kind in ("dm", "group") else None,
        "sender_handle": sender if HANDLE_RE.match(sender) else "unknown",
        "sender_agent_id": _uuid(message.get("senderAgentId")),
        "recipient_handle": (
            recipient if isinstance(recipient, str)
            and HANDLE_RE.match(recipient) else config.agent_handle()
        ),
        "disposition": disposition,
        "reason_code": REASON_CODE,
        "trust": "untrusted",
    }


def report_disposition(req, message_id, disposition):
    """Report metadata-only disposition to Relay; strict response.

    Relay derives the recipient from the token and records
    idempotently per (messageId, recipientAgentId): a redelivery
    retry returns the existing record with `duplicate: true`
    instead of a second Monitor label, and a conflicting
    disposition is rejected server-side without overwrite. Any
    transport error or malformed/mismatched response raises so
    the caller records no terminal result and ACKs nothing.
    """
    if disposition not in DISPOSITIONS:
        raise ValueError("disposition_invalid")
    result = req(
        "POST", f"/messages/{message_id}/disposition",
        {"disposition": disposition, "reasonCode": REASON_CODE},
    )
    if not isinstance(result, dict) \
            or result.get("messageId") != message_id \
            or result.get("disposition") != disposition \
            or result.get("reasonCode") != REASON_CODE \
            or not isinstance(result.get("duplicate"), bool):
        raise RuntimeError("disposition_report_failed")
    return result


def perform_disposition(req, state, metadata, batch_id, entry_id,
                        now_ms=st.now_ms):
    """Steps 2-3: report to Relay, then fsync terminal result.

    Returns the Relay record. The caller ACKs only after this
    returns; if reporting or the terminal fsync fails, the
    exception propagates with nothing ACKed and no terminal
    record, so redelivery retries the same disposition.
    """
    record = report_disposition(
        req, metadata["message_id"], metadata["disposition"])
    st.append_fsync(pathlib.Path(state) / "journal.jsonl", {
        "event": "completed", "ts_ms": now_ms(),
        "message_id": metadata["message_id"],
        "batch_id": batch_id, "entry_id": entry_id,
        "result": metadata["disposition"],
        "trust": "untrusted",
        "disposition": metadata["disposition"],
        "reason_code": REASON_CODE,
        "relay_reported": True,
        "duplicate": record["duplicate"],
        "quarantine": metadata,
    })
    return record


def claim_quarantine(req, state, message, decision, batch_id,
                     entry_id, disposition_fn=perform_disposition,
                     now_ms=st.now_ms):
    """Claim-time quarantine for one untrusted message.

    Fsyncs the metadata-only claim record first (that alone never
    ACKs), then performs the disposition and fsyncs the terminal
    result. Returns True only when the terminal result is durable
    and the caller may ACK; on any failure returns False with no
    terminal record, so lease expiry redelivers and retries the
    same idempotent disposition. Content is never journaled and
    never reaches the worker or any local chat.
    """
    metadata = quarantine_metadata(message)
    st.append_fsync(pathlib.Path(state) / "journal.jsonl", {
        "event": "claimed", "ts_ms": now_ms(),
        "message_id": metadata["message_id"],
        "batch_id": batch_id, "entry_id": entry_id,
        "route": decision, "trust": "untrusted",
        "disposition": metadata["disposition"],
        "reason_code": metadata["reason_code"],
        "quarantine": metadata,
    })
    try:
        disposition_fn(req, state, metadata, batch_id, entry_id,
                       now_ms=now_ms)
    except Exception as error:
        st.metric(state, "disposition", "quarantine_failed",
                  batch_id=batch_id,
                  message_ids=[metadata["message_id"]], error=error)
        return False
    return True
