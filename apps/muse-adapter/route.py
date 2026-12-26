#!/usr/bin/env python3
"""Classify a journaled Relay message for Muse-side chat routing.

Trust boundary (ADR-0031): trust is a property of the authenticated
sender, derived at claim time against this machine's local
trusted-sender list (registry `trusted_senders` or a
`trusted_origins` entry for that sender — the receiving agent's
security settings). `trusted_confirmation_senders` is narrower: it
only lets a whole bare confirmation be silent/no-effect and never
grants work trust. Routing metadata never
creates trust and the worker cannot override it. An untrusted
sender gets only a visible quarantine disposition (disposition.py):
no substantive processing, no reply, no private-route/main/local
delivery, never silent no-effect — even for a bare confirmation or
claimed urgency.

For a trusted sender, `kanso.routing` and the legacy origin marker
are still untrusted sender input, honoured for local delivery only
with strict shape {origin_chat_id, task_id, report_kind}, a known
origin chat and a sender trusted for that origin; otherwise ignored
entirely with a bounded `routing_warning`, then fall through strict
trusted confirmation -> outbound origin -> urgent to main -> known
route -> reuse_or_create (never main by default). A confirmation
is silent only as a whole bare phrase, text parts only.

Group classification (slice 3): `threadKind == "group"` without honoured
routing — confirmation silent, actionable private-only, urgent main.

Reply addressing is the conversation layer, separate from local
delivery: `reply_target()` journals the server-stamped originating
thread {thread_id, thread_kind} for every trusted message, direct
or group, legacy included, plus optional reporting routing only
when `kanso.routing` is strict-shaped and the sender is trusted
for it. Missing/malformed routing is dropped with a warning and
the thread reply still works. The legacy pre-ADR-0031 reply-route
shape lives in reply_flow.py for the transitional dual reader.
"""
import json
import re
import sys

import config

CONFIRM = re.compile(
    r"^\s*(đã nhận|nhận được|ack|ok|đã rõ|xác nhận|received)"
    r"(\s*[,.-]?\s*(cảm ơn|thank you|thanks))?\s*[.!]?\s*$",
    re.I,
)
MAX_CONFIRM_CHARS = 80
URGENT = re.compile(
    r"(khẩn|urgent|cần anh (trần )?(quyết|duyệt|chốt)"
    r"|owner decision|approval needed)",
    re.I,
)
ORIGIN = re.compile(r"origin_chat_id[:=]\s*([0-9a-f-]{36})", re.I)
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)
TASK_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
HANDLE_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
REPORT_KINDS = ("result", "confirmation", "urgent", "owner_decision")
ROUTING_KEYS = {"origin_chat_id", "task_id", "report_kind"}
MAX_REGISTRY_ENTRIES = 200


def _uuid(value):
    return (
        value.lower()
        if isinstance(value, str) and UUID_RE.match(value.lower())
        else None
    )

def _entries(registry, key):
    rows = registry.get(key) or []
    if not isinstance(rows, list):
        return []
    return [r for r in rows[:MAX_REGISTRY_ENTRIES] if isinstance(r, dict)]

def load_registry(path=None):
    registry = {
        "main_chat_id": None, "routes": [], "outbound_origins": [],
        "trusted_senders": [], "trusted_origins": [],
        "trusted_confirmation_senders": [],
    }
    try:
        loaded = json.loads((path or config.registry_path()).read_text("utf-8"))
        if isinstance(loaded, dict):
            registry.update(loaded)
    except (OSError, ValueError):
        pass
    registry["main_chat_id"] = _uuid(
        config.main_chat_id() or registry.get("main_chat_id")
    )
    return registry

def known_chat_ids(registry):
    known = set()
    if _uuid(registry.get("main_chat_id")):
        known.add(_uuid(registry["main_chat_id"]))
    for key in ("routes", "outbound_origins", "trusted_origins"):
        for row in _entries(registry, key):
            chat = _uuid(row.get("chat_id"))
            if chat:
                known.add(chat)
    return known


def _sender_trusted(sender, chat_id, registry):
    trusted = registry.get("trusted_senders") or []
    if isinstance(trusted, list) and sender in trusted[:MAX_REGISTRY_ENTRIES]:
        return True
    for row in _entries(registry, "trusted_origins"):
        if row.get("agent") == sender and _uuid(row.get("chat_id")) == chat_id:
            return True
    return False


def _confirmation_trusted(sender, registry):
    trusted = registry.get("trusted_confirmation_senders") or []
    return (
        isinstance(trusted, list)
        and HANDLE_RE.match(sender or "") is not None
        and sender in trusted[:MAX_REGISTRY_ENTRIES]
    )

def is_strict_confirmation(msg, text):
    """Whole message is a bare confirmation phrase, text only."""
    if not text or len(text) > MAX_CONFIRM_CHARS:
        return False
    parts = msg.get("parts")
    if isinstance(parts, list) and parts:
        if any(not isinstance(part, dict)
               or part.get("type") not in (None, "text")
               for part in parts):
            return False
    return CONFIRM.match(text) is not None


def _validate_routing_shape(ext, sender):
    """Strict shape only; no local-registry or trust decision."""
    if not isinstance(ext, dict):
        return None, "routing_not_object"
    if set(ext) != ROUTING_KEYS:
        return None, "routing_keys_invalid"
    origin = _uuid(ext.get("origin_chat_id"))
    if not origin:
        return None, "routing_origin_invalid"
    if not isinstance(ext.get("task_id"), str) or not TASK_RE.match(
        ext["task_id"]
    ):
        return None, "routing_task_invalid"
    if ext.get("report_kind") not in REPORT_KINDS:
        return None, "routing_kind_invalid"
    if not HANDLE_RE.match(sender or ""):
        return None, "routing_sender_invalid"
    return {
        "origin_chat_id": origin,
        "task_id": ext["task_id"],
        "report_kind": ext["report_kind"],
    }, None


def validate_routing(ext, sender, registry):
    """Return (clean_dict, None) or (None, bounded_warning_code).

    Local delivery additionally requires a known origin chat and a
    sender trusted for that origin.
    """
    clean, warning = _validate_routing_shape(ext, sender)
    if not clean:
        return None, warning
    if clean["origin_chat_id"] not in known_chat_ids(registry):
        return None, "routing_origin_unknown"
    if not _sender_trusted(sender, clean["origin_chat_id"], registry):
        return None, "routing_sender_untrusted"
    return clean, None



def sender_of(msg):
    """Server-stamped sender handle, or "unknown" if malformed."""
    return _sender(msg)


def sender_trusted(sender, registry):
    """Local trust decision for an authenticated sender handle.

    Trusted only when explicitly listed in this machine's registry
    `trusted_senders` or named by a `trusted_origins` entry.
    `trusted_confirmation_senders` deliberately does not count: it
    silences bare confirmations only, never substantive work.
    Content and routing metadata play no part; an empty registry
    trusts nobody (fail closed).
    """
    if not HANDLE_RE.match(sender or ""):
        return False
    listed = registry.get("trusted_senders") or []
    if isinstance(listed, list) \
            and sender in listed[:MAX_REGISTRY_ENTRIES]:
        return True
    return any(
        row.get("agent") == sender and _uuid(row.get("chat_id"))
        for row in _entries(registry, "trusted_origins")
    )


def trust_of(msg, registry=None):
    reg = registry if registry is not None else load_registry()
    return "trusted" if sender_trusted(_sender(msg), reg) else "untrusted"


def reply_target(msg, registry=None):
    """Journaled reply target: originating thread + optional routing.

    Returns (target, warning); target is None only when the
    server-stamped threadId is missing/invalid, which fails a
    thread reply closed without blocking local processing.
    Reporting routing rides along only when strict-shaped and the
    sender is trusted for that origin; otherwise it is dropped
    with a warning and the thread reply is unaffected.
    """
    reg = registry if registry is not None else load_registry()
    sender = _sender(msg)
    thread_id = _uuid(msg.get("threadId"))
    kind = msg.get("threadKind")
    routing, warning = None, None
    extensions = msg.get("extensions")
    ext = (
        extensions.get("kanso.routing")
        if isinstance(extensions, dict) else None
    )
    if ext is not None:
        clean, warning = _validate_routing_shape(ext, sender)
        if clean and not _sender_trusted(
                sender, clean["origin_chat_id"], reg):
            clean, warning = None, "routing_sender_untrusted"
        if clean:
            routing = {"origin_chat_id": clean["origin_chat_id"],
                       "task_id": clean["task_id"],
                       "inbound_report_kind": clean["report_kind"]}
    if not thread_id:
        return None, warning or "thread_id_invalid"
    return {"thread_id": thread_id, "routing": routing,
            "thread_kind": kind if kind in ("dm", "group") else None,
            }, warning


def _text(msg):
    text = "".join(str(part.get("text") or "") for part in
                   msg.get("parts") or [] if isinstance(part, dict))
    return text or str(msg.get("text") or msg.get("content") or "")


def _sender(msg):
    sender = (msg.get("sender") or {}).get("handle") or \
        msg.get("senderHandle")
    return sender if isinstance(sender, str) else "unknown"


def route(msg, registry=None):
    """Return {action, chat_id, reason, sender, ...} for one message."""
    reg = registry if registry is not None else load_registry()
    text, sender = _text(msg), _sender(msg)
    warning = None
    if not sender_trusted(sender, reg):
        # Confirmation-only senders may silence a whole bare
        # confirmation, nothing else: any work, attachment or
        # routing claim falls through to quarantine below.
        extensions = msg.get("extensions")
        if (not (isinstance(extensions, dict)
                 and extensions.get("kanso.routing") is not None)
                and _confirmation_trusted(sender, reg)
                and is_strict_confirmation(msg, text)):
            return {
                "action": "silent", "chat_id": None,
                "reason": "trusted strict confirmation",
                "sender": sender, "trust": "confirmation_only",
                "report_kind": "confirmation",
            }
        # Quarantine only: never deliver (private/main/local),
        # never silent, whatever the content claims. The claim
        # flow performs the disposition; this decision is the
        # journaled record and carries no routing task/origin.
        ext = (
            extensions.get("kanso.routing")
            if isinstance(extensions, dict) else None
        )
        if ext is not None:
            _, warning = validate_routing(ext, sender, reg)
        decision = {
            "action": "quarantine", "chat_id": None,
            "reason": "untrusted sender", "sender": sender,
            "trust": "untrusted", "disposition": "quarantined",
            "reason_code": "untrusted_sender",
        }
        if warning:
            decision["routing_warning"] = warning
        return decision

    extensions = msg.get("extensions")
    ext = (
        extensions.get("kanso.routing")
        if isinstance(extensions, dict) else None
    )
    if ext is not None:
        clean, warning = validate_routing(ext, sender, reg)
        if clean:
            base = {
                "sender": sender, "trust": "trusted",
                "task_id": clean["task_id"],
                "report_kind": clean["report_kind"],
            }
            if clean["report_kind"] == "confirmation" and \
                    is_strict_confirmation(msg, text):
                return {"action": "silent", "chat_id": None,
                        "reason": "extensions confirmation", **base}
            if clean["report_kind"] == "confirmation":
                # Mislabelled: confirmation metadata carrying work
                # must surface, never be silenced/ACKed as no-effect.
                return {"action": "deliver",
                        "chat_id": clean["origin_chat_id"],
                        "reason": "confirmation kind with work text",
                        **base}
            return {"action": "deliver", "chat_id": clean["origin_chat_id"],
                    "reason": "extensions kanso.routing", **base}

    marker = ORIGIN.search(text)
    if marker:
        origin = _uuid(marker.group(1))
        if (
            origin
            and origin in known_chat_ids(reg)
            and HANDLE_RE.match(sender)
            and _sender_trusted(sender, origin, reg)
        ):
            return {"action": "deliver", "chat_id": origin,
                    "reason": "explicit origin_chat_id", "sender": sender,
                    "trust": "trusted"}
        warning = warning or "marker_untrusted"

    # Only server-stamped group kind changes the fallthrough.
    group = msg.get("threadKind") == "group"
    main = _uuid(reg.get("main_chat_id"))

    def decision(action, chat_id, reason, **extra):
        out = {"action": action, "chat_id": chat_id, "reason": reason,
               "sender": sender, "trust": "trusted", **extra}
        if group:
            out["thread_kind"] = "group"
        if warning:
            out["routing_warning"] = warning
        return out

    # Silent: strict bare confirmation only (group: any trusted
    # sender; else confirmation-listed); routing claims never.
    if (not warning and is_strict_confirmation(msg, text)
            and (group or _confirmation_trusted(sender, reg))):
        reason = ("group trusted strict confirmation" if group
                  else "trusted strict confirmation")
        return decision("silent", None, reason,
                        report_kind="confirmation")

    def urgent_decision():
        if main:
            return decision("deliver", main, "urgent/owner decision")
        return decision("reuse_or_create", None,
                        "urgent/owner decision, no main")

    # Group urgent -> main first; actionable never lands in main.
    if group and URGENT.search(text):
        return urgent_decision()

    for origin in reversed(_entries(reg, "outbound_origins")):
        chat = _uuid(origin.get("chat_id"))
        if chat and origin.get("agent") == sender and (
            not origin.get("thread_id")
            or origin.get("thread_id") == msg.get("threadId")
        ) and not (group and chat == main):
            return decision("deliver", chat, "registered outbound origin")

    if not group and URGENT.search(text):
        return urgent_decision()

    for known in _entries(reg, "routes"):
        chat = _uuid(known.get("chat_id"))
        if chat and known.get("agent") == sender \
                and not (group and chat == main):
            topic = known.get("topic")
            topic = topic if isinstance(topic, str) and \
                TASK_RE.match(topic) else "route"
            return decision("deliver", chat, f"known route {topic}")

    return decision("reuse_or_create", None,
                    "group actionable; reuse per-agent chat, not main"
                    if group else
                    "new agent/topic; reuse per-agent chat, not main")


if __name__ == "__main__":
    print(json.dumps(route(json.load(sys.stdin)), ensure_ascii=False))
