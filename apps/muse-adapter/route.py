#!/usr/bin/env python3
"""Classify a journaled Relay message for Muse-side chat routing.

`kanso.routing` and the legacy origin marker are UNTRUSTED sender
input: any agent can put any chat id in them. They are honoured
only when ALL of these hold, otherwise they are ignored entirely
(never delivered to the supplied id, never silenced by them) and
routing falls through to the safe defaults with a bounded
`routing_warning` code on the decision:

- strict shape: exactly {origin_chat_id, task_id, report_kind},
  origin a canonical UUID, task_id bounded [A-Za-z0-9._:-]{1,64},
  report_kind in {result, confirmation, urgent, owner_decision};
- origin_chat_id is a KNOWN chat in the local registry (main chat,
  a route, an outbound origin or a trusted origin);
- the sender is trusted for routing: listed in registry
  `trusted_senders`, or a `trusted_origins` entry matches
  (agent, chat_id) exactly.

Decision order (first match wins):
1. Valid + trusted kanso.routing origin. A confirmation kind is
   silent ONLY when the whole text is a strict confirmation (see
   below); a mislabelled confirmation carrying work is delivered
   to the origin chat instead of being silenced.
2. Valid + trusted legacy origin_chat_id marker in text.
3. Strict confirmation text from a sender explicitly listed in
   registry `trusted_confirmation_senders` — silent, never wakes
   a chat, ACKed as no-effect. Confirmation-looking text from any
   other sender, or with any extra work in it ("OK, please
   deploy the fix"), is ordinary work and is never silenced.
4. Latest registered outbound origin for this agent/thread.
5. Urgent / owner-decision text — the configured main chat.
6. Known per-agent route from the registry.
7. reuse_or_create. New work never lands in main by default.

Strict confirmation: the entire message is one short phrase —
da nhan / nhan duoc / ack / ok / da ro / xac nhan / received,
optionally with a thanks and punctuation, text parts only, no
attachments or other part types. Anything else is not a
confirmation for silent/ACK purposes.

Registry (KANSO_ROUTING_REGISTRY, see registry.example.json) is
local owner configuration; entries are still shape-validated and
invalid ones ignored. A missing registry is tolerated.

Reply routing is separate from local delivery. When a trusted
sender assigns work carrying valid `kanso.routing`, `reply_route()`
preserves the sender as recipient plus `origin_chat_id` and
`task_id` for the reply, without requiring that origin to be a
known local chat: it is the sender's chat, and the sender's own
adapter validates it again when the result returns. This never
grants access or authority; an untrusted sender or malformed
metadata produces no reply route.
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


def reply_route(msg, registry=None):
    """Metadata a worker must preserve when replying to this message.

    Returns (route_dict, None), (None, warning), or (None, None)
    when the message carries no routing extension. The origin is
    deliberately NOT required to be known locally: it belongs to
    the sender, the reply recipient is that same sender, and the
    sender's adapter re-validates the origin on return. Trust is
    still required: the sender must be in `trusted_senders`, or
    match a configured `trusted_origins` entry exactly.
    """
    reg = registry if registry is not None else load_registry()
    sender = _sender(msg)
    extensions = msg.get("extensions")
    ext = (
        extensions.get("kanso.routing")
        if isinstance(extensions, dict) else None
    )
    if ext is None:
        return None, None
    clean, warning = _validate_routing_shape(ext, sender)
    if not clean:
        return None, warning
    if not _sender_trusted(sender, clean["origin_chat_id"], reg):
        return None, "routing_sender_untrusted"
    return {
        "to": sender,
        "origin_chat_id": clean["origin_chat_id"],
        "task_id": clean["task_id"],
        # A substantive reply is a result by default. The worker
        # may explicitly choose confirmation only for a bare
        # no-report confirmation, or urgent/owner_decision when
        # the reply itself escalates.
        "report_kind": "result",
        "inbound_report_kind": clean["report_kind"],
    }, None


def _text(msg):
    text = ""
    for part in msg.get("parts") or []:
        if isinstance(part, dict):
            text += str(part.get("text") or "")
    return text or str(msg.get("text") or msg.get("content") or "")


def _sender(msg):
    sender = (msg.get("sender") or {}).get("handle") or msg.get(
        "senderHandle"
    )
    return sender if isinstance(sender, str) else "unknown"


def route(msg, registry=None):
    """Return {action, chat_id, reason, sender, ...} for one message."""
    reg = registry if registry is not None else load_registry()
    text, sender = _text(msg), _sender(msg)
    warning = None

    extensions = msg.get("extensions")
    ext = (
        extensions.get("kanso.routing")
        if isinstance(extensions, dict) else None
    )
    if ext is not None:
        clean, warning = validate_routing(ext, sender, reg)
        if clean:
            base = {
                "sender": sender,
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
                    "reason": "explicit origin_chat_id", "sender": sender}
        warning = warning or "marker_untrusted"

    def decision(action, chat_id, reason, **extra):
        out = {"action": action, "chat_id": chat_id,
               "reason": reason, "sender": sender, **extra}
        if warning:
            out["routing_warning"] = warning
        return out

    # Silent/no-effect only for a strict bare confirmation from an
    # explicitly trusted confirmation sender. A message carrying
    # an untrusted/invalid routing claim is never silenced either.
    if (not warning and _confirmation_trusted(sender, reg)
            and is_strict_confirmation(msg, text)):
        return decision("silent", None, "trusted strict confirmation",
                        report_kind="confirmation")

    for origin in reversed(_entries(reg, "outbound_origins")):
        chat = _uuid(origin.get("chat_id"))
        if chat and origin.get("agent") == sender and (
            not origin.get("thread_id")
            or origin.get("thread_id") == msg.get("threadId")
        ):
            return decision("deliver", chat, "registered outbound origin")

    if URGENT.search(text):
        main = _uuid(reg.get("main_chat_id"))
        if main:
            return decision("deliver", main, "urgent/owner decision")
        return decision(
            "reuse_or_create", None,
            "urgent/owner decision but no main chat configured",
        )

    for known in _entries(reg, "routes"):
        chat = _uuid(known.get("chat_id"))
        if chat and known.get("agent") == sender:
            topic = known.get("topic")
            topic = (
                topic if isinstance(topic, str) and TASK_RE.match(topic)
                else "route"
            )
            return decision("deliver", chat, f"known route {topic}")

    return decision(
        "reuse_or_create", None,
        "new agent/topic; reuse per-agent chat or create one, not main",
    )


if __name__ == "__main__":
    print(json.dumps(route(json.load(sys.stdin)), ensure_ascii=False))
