#!/usr/bin/env python3
"""Classify a journaled Relay message for Muse-side chat routing.

Decision order (first match wins):
1. extensions["kanso.routing"].origin_chat_id — the sender named the
   chat that owns the task; report_kind=confirmation stays silent.
2. An explicit origin_chat_id=<uuid> marker in the text (legacy
   fallback written by send_routed.py when the extension is rejected).
3. The latest registered outbound origin for this agent/thread.
4. Confirmation-only text — silent, never wakes a chat.
5. Urgent / owner-decision text — the configured main chat.
6. A known per-agent route from the registry.
7. Otherwise reuse_or_create: reuse the per-agent topic chat or
   create one. New work never lands in the main chat by default.

The registry is a JSON file (KANSO_ROUTING_REGISTRY, default
$KANSO_ADAPTER_STATE_DIR/registry.json); see registry.example.json.
A missing registry is tolerated: routing then relies on extensions,
markers and KANSO_MAIN_CHAT_ID only.
"""
import json
import re
import sys

import config

CONFIRM = re.compile(
    r"^\s*(đã nhận|nhận được|ack|ok|đã rõ|xác nhận|received)\b", re.I
)
URGENT = re.compile(
    r"(khẩn|urgent|cần anh (trần )?(quyết|duyệt|chốt)"
    r"|owner decision|approval needed)",
    re.I,
)
ORIGIN = re.compile(r"origin_chat_id[:=]\s*([0-9a-f-]{36})", re.I)


def load_registry(path=None):
    registry = {"main_chat_id": None, "routes": [], "outbound_origins": []}
    try:
        loaded = json.loads((path or config.registry_path()).read_text("utf-8"))
        if isinstance(loaded, dict):
            registry.update(loaded)
    except (OSError, ValueError):
        pass
    # The environment is the per-agent override for the main chat.
    registry["main_chat_id"] = config.main_chat_id() or registry.get(
        "main_chat_id"
    )
    return registry


def _text(msg):
    text = ""
    for part in msg.get("parts") or []:
        if isinstance(part, dict):
            text += str(part.get("text") or "")
    return text or str(msg.get("text") or msg.get("content") or "")


def _sender(msg):
    return (
        (msg.get("sender") or {}).get("handle")
        or msg.get("senderHandle")
        or "unknown"
    )


def route(msg, registry=None):
    """Return {action, chat_id, reason, sender, ...} for one message."""
    reg = registry if registry is not None else load_registry()
    text = _text(msg)
    sender = _sender(msg)

    ext = (msg.get("extensions") or {}).get("kanso.routing") or {}
    if ext.get("origin_chat_id"):
        kind = ext.get("report_kind") or "result"
        base = {
            "sender": sender,
            "task_id": ext.get("task_id"),
            "report_kind": kind,
        }
        if kind == "confirmation":
            return {
                "action": "silent",
                "chat_id": None,
                "reason": "extensions confirmation",
                **base,
            }
        return {
            "action": "deliver",
            "chat_id": ext["origin_chat_id"],
            "reason": "extensions kanso.routing",
            **base,
        }

    marker = ORIGIN.search(text)
    if marker:
        return {
            "action": "deliver",
            "chat_id": marker.group(1),
            "reason": "explicit origin_chat_id",
            "sender": sender,
        }

    for origin in reversed(reg.get("outbound_origins") or []):
        if origin.get("agent") == sender and (
            not origin.get("thread_id")
            or origin.get("thread_id") == msg.get("threadId")
        ):
            return {
                "action": "deliver",
                "chat_id": origin["chat_id"],
                "reason": "registered outbound origin",
                "sender": sender,
            }

    if CONFIRM.search(text) and len(text) < 300:
        return {
            "action": "silent",
            "chat_id": None,
            "reason": "confirmation only",
            "sender": sender,
        }

    if URGENT.search(text):
        if reg.get("main_chat_id"):
            return {
                "action": "deliver",
                "chat_id": reg["main_chat_id"],
                "reason": "urgent/owner decision",
                "sender": sender,
            }
        return {
            "action": "reuse_or_create",
            "chat_id": None,
            "reason": "urgent/owner decision but no main chat configured",
            "sender": sender,
        }

    for known in reg.get("routes") or []:
        if known.get("agent") == sender:
            return {
                "action": "deliver",
                "chat_id": known["chat_id"],
                "reason": f"known route {known.get('topic')}",
                "sender": sender,
            }

    return {
        "action": "reuse_or_create",
        "chat_id": None,
        "reason": "new agent/topic; reuse per-agent chat or create one, "
        "not main",
        "sender": sender,
    }


if __name__ == "__main__":
    print(json.dumps(route(json.load(sys.stdin)), ensure_ascii=False))
