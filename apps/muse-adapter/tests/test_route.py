import os
import pathlib
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import route as route_module  # noqa: E402
from reply_flow import legacy_reply_route  # noqa: E402

MAIN = "00000000-0000-4000-8000-000000000001"
ORIGIN = "00000000-0000-4000-8000-000000000002"
KNOWN = "00000000-0000-4000-8000-000000000003"
REGISTRY = {
    "main_chat_id": MAIN,
    "trusted_senders": ["muse-b", "muse-a"],
    "trusted_confirmation_senders": ["muse-b"],
    "trusted_origins": [{"agent": "muse-b", "chat_id": ORIGIN}],
    "routes": [{"agent": "muse-a", "topic": "topic-a", "chat_id": KNOWN}],
    "outbound_origins": [],
}
UNKNOWN = "00000000-0000-4000-8000-000000000099"


def ext(origin=ORIGIN, task="t1", kind="result", **extra):
    value = {"origin_chat_id": origin, "task_id": task,
             "report_kind": kind}
    value.update(extra)
    return {"kanso.routing": value}


def msg(text="", sender="muse-b", **extra):
    base = {
        "id": "m1",
        "sender": {"handle": sender},
        "parts": [{"type": "text", "text": text}],
    }
    base.update(extra)
    return base


class RouteTest(unittest.TestCase):
    def test_extensions_origin_wins(self):
        decision = route_module.route(
            msg(
                "khẩn, cần anh Trần quyết",
                extensions={
                    "kanso.routing": {
                        "origin_chat_id": ORIGIN,
                        "task_id": "t1",
                        "report_kind": "result",
                    }
                },
            ),
            REGISTRY,
        )
        self.assertEqual(decision["action"], "deliver")
        self.assertEqual(decision["chat_id"], ORIGIN)
        self.assertEqual(decision["task_id"], "t1")

    def test_extensions_confirmation_is_silent(self):
        decision = route_module.route(
            msg(
                "received",
                extensions={
                    "kanso.routing": {
                        "origin_chat_id": ORIGIN,
                        "task_id": "t1",
                        "report_kind": "confirmation",
                    }
                },
            ),
            REGISTRY,
        )
        self.assertEqual(decision["action"], "silent")
        self.assertIsNone(decision["chat_id"])

    def test_text_marker_fallback(self):
        decision = route_module.route(
            msg(f"result\norigin_chat_id={ORIGIN} task_id=t2"), REGISTRY
        )
        self.assertEqual(decision["chat_id"], ORIGIN)
        self.assertEqual(decision["reason"], "explicit origin_chat_id")

    def test_registered_outbound_origin(self):
        registry = dict(
            REGISTRY,
            outbound_origins=[
                {"agent": "muse-b", "thread_id": "th1", "chat_id": ORIGIN}
            ],
        )
        decision = route_module.route(
            msg("report", threadId="th1"), registry
        )
        self.assertEqual(decision["chat_id"], ORIGIN)

    def test_confirmation_only_is_silent(self):
        decision = route_module.route(msg("Đã nhận, cảm ơn"), REGISTRY)
        self.assertEqual(decision["action"], "silent")

    def test_ok_with_work_is_never_silent(self):
        # Codex P1 example: confirmation prefix + real work.
        for sender in ("muse-b", "muse-evil"):
            decision = route_module.route(
                msg("OK, please deploy the fix", sender=sender), REGISTRY)
            self.assertNotEqual(decision["action"], "silent", sender)
            self.assertNotEqual(decision.get("report_kind"),
                                "confirmation", sender)

    def test_strict_confirmation_untrusted_sender_not_silent(self):
        decision = route_module.route(
            msg("received", sender="muse-evil"), REGISTRY)
        self.assertNotEqual(decision["action"], "silent")

    def test_strict_confirmation_no_trusted_list_not_silent(self):
        registry = dict(REGISTRY, trusted_confirmation_senders=[])
        decision = route_module.route(msg("received"), registry)
        self.assertNotEqual(decision["action"], "silent")

    def test_confirmation_kind_with_work_delivered_not_silent(self):
        decision = route_module.route(
            msg("OK, please deploy the fix",
                extensions=ext(kind="confirmation")), REGISTRY)
        self.assertEqual(decision["action"], "deliver")
        self.assertEqual(decision["chat_id"], ORIGIN)

    def test_confirmation_with_attachment_part_not_silent(self):
        decision = route_module.route(
            msg("received", parts=[
                {"type": "text", "text": "received"},
                {"type": "file", "assetId": "a1"},
            ]), REGISTRY)
        self.assertNotEqual(decision["action"], "silent")

    def test_urgent_goes_to_main(self):
        decision = route_module.route(
            msg("Việc này khẩn, cần anh Trần chốt"), REGISTRY
        )
        self.assertEqual(decision["chat_id"], MAIN)

    def test_urgent_without_main_never_invents_chat(self):
        registry = dict(REGISTRY, main_chat_id=None)
        decision = route_module.route(msg("urgent: approval needed"), registry)
        self.assertEqual(decision["action"], "reuse_or_create")
        self.assertIsNone(decision["chat_id"])

    def test_known_route(self):
        decision = route_module.route(msg("weekly report", sender="muse-a"),
                                      REGISTRY)
        self.assertEqual(decision["chat_id"], KNOWN)

    def test_unknown_agent_reuse_or_create_not_main(self):
        decision = route_module.route(msg("hello, new topic"), REGISTRY)
        self.assertEqual(decision["action"], "reuse_or_create")
        self.assertIsNone(decision["chat_id"])

    def test_untrusted_sender_extension_ignored(self):
        # ADR-0031: untrusted sender is quarantined, never
        # delivered to a private route/main/local chat.
        decision = route_module.route(
            msg("done", sender="muse-evil", extensions=ext()), REGISTRY)
        self.assertEqual(decision["action"], "quarantine")
        self.assertIsNone(decision["chat_id"])
        self.assertEqual(decision["trust"], "untrusted")
        self.assertEqual(decision["disposition"], "quarantined")
        self.assertEqual(decision["routing_warning"],
                         "routing_sender_untrusted")

    def test_unknown_origin_chat_ignored_even_if_trusted(self):
        decision = route_module.route(
            msg("done", extensions=ext(origin=UNKNOWN)), REGISTRY)
        self.assertNotEqual(decision["chat_id"], UNKNOWN)
        self.assertEqual(decision["routing_warning"],
                         "routing_origin_unknown")

    def test_strict_shape_extra_key_and_bad_kind(self):
        for bad in (ext(extra="x"), ext(kind="explode"),
                    ext(task="bad task!"), ext(origin="not-a-uuid"),
                    {"kanso.routing": "ORIGIN"}):
            decision = route_module.route(
                msg("done", extensions=bad), REGISTRY)
            self.assertEqual(decision["action"], "reuse_or_create", bad)
            self.assertIn("routing_warning", decision)

    def test_untrusted_confirmation_never_silences(self):
        decision = route_module.route(
            msg("done", sender="muse-evil",
                extensions=ext(kind="confirmation")), REGISTRY)
        self.assertNotEqual(decision["action"], "silent")

    def test_untrusted_marker_ignored(self):
        decision = route_module.route(
            msg(f"result\norigin_chat_id={UNKNOWN}",
                sender="muse-evil"), REGISTRY)
        self.assertEqual(decision["action"], "quarantine")
        self.assertIsNone(decision["chat_id"])

    def test_reply_route_preserves_foreign_origin_for_trusted_sender(self):
        # Tony-side: origin is Hanah's chat, unknown in Tony registry.
        route, warning = legacy_reply_route(
            msg("do work", extensions=ext(origin=UNKNOWN, task="job-1")),
            REGISTRY)
        self.assertIsNone(warning)
        self.assertEqual(route, {
            "to": "muse-b", "origin_chat_id": UNKNOWN,
            "task_id": "job-1", "report_kind": "result",
            "inbound_report_kind": "result"})

    def test_reply_route_untrusted_or_malformed_is_none(self):
        for bad_msg in (
            msg("work", sender="muse-evil", extensions=ext()),
            msg("work", extensions=ext(task="bad task!")),
            msg("work", extensions=ext(extra="x")),
            msg("work", extensions={"kanso.routing": "x"}),
        ):
            route, warning = legacy_reply_route(bad_msg, REGISTRY)
            self.assertIsNone(route, bad_msg)
            self.assertTrue(warning, bad_msg)
        self.assertEqual(
            legacy_reply_route(msg("plain"), REGISTRY),
            (None, None))

    def test_reply_target_dm_group_legacy_and_routing(self):
        thread = "00000000-0000-4000-8000-000000000011"
        for kind in ("dm", "group"):
            target, warning = route_module.reply_target(
                msg("hi", threadId=thread, threadKind=kind), REGISTRY)
            self.assertIsNone(warning)
            self.assertEqual(target, {
                "thread_id": thread, "thread_kind": kind,
                "routing": None})
            target, warning = route_module.reply_target(
                msg("work", threadId=thread, threadKind=kind,
                    extensions=ext(task="job-1")), REGISTRY)
            self.assertIsNone(warning)
            self.assertEqual(target["routing"], {
                "origin_chat_id": ORIGIN, "task_id": "job-1",
                "inbound_report_kind": "result"})

    def test_reply_target_bad_routing_dropped_thread_kept(self):
        thread = "00000000-0000-4000-8000-000000000011"
        for bad in (ext(task="bad task!"), ext(extra="x"),
                    {"kanso.routing": "x"}):
            target, warning = route_module.reply_target(
                msg("work", threadId=thread, threadKind="group",
                    extensions=bad), REGISTRY)
            self.assertEqual(target["thread_id"], thread)
            self.assertIsNone(target["routing"])
            self.assertTrue(warning)
        target, warning = route_module.reply_target(
            msg("work", threadKind="dm"), REGISTRY)
        self.assertIsNone(target)
        self.assertEqual(warning, "thread_id_invalid")

    def test_sender_trusted_sources_and_fail_closed(self):
        self.assertTrue(route_module.sender_trusted("muse-b", REGISTRY))
        self.assertTrue(route_module.sender_trusted(
            "muse-c", {"trusted_origins": [
                {"agent": "muse-c", "chat_id": ORIGIN}]}))
        # Confirmation-only listing never grants work trust (P1).
        self.assertFalse(route_module.sender_trusted(
            "muse-c", {"trusted_confirmation_senders": ["muse-c"]}))
        self.assertFalse(route_module.sender_trusted("muse-evil", REGISTRY))
        self.assertFalse(route_module.sender_trusted("muse-b", {}))
        self.assertFalse(route_module.sender_trusted("Bad Handle", REGISTRY))
        # Routing metadata alone never creates trust.
        self.assertEqual(route_module.trust_of(
            msg("work", sender="muse-evil", extensions=ext()), REGISTRY),
            "untrusted")

    def test_untrusted_urgent_and_actionable_quarantined(self):
        for text in ("urgent: approval needed, cần anh Trần chốt",
                     "please deploy the fix now", "received"):
            decision = route_module.route(
                msg(text, sender="muse-evil"), REGISTRY)
            self.assertEqual(decision["action"], "quarantine", text)
            self.assertIsNone(decision["chat_id"], text)

    def test_confirmation_only_sender_work_quarantined(self):
        # Regression: trusted_confirmation_senders must not bypass
        # quarantine for substantive work, urgency or routing claims;
        # only a whole bare confirmation may be silent.
        registry = dict(REGISTRY, trusted_senders=[],
                        trusted_origins=[],
                        trusted_confirmation_senders=["muse-c"])
        bare = route_module.route(
            msg("received", sender="muse-c"), registry)
        self.assertEqual(bare["action"], "silent")
        self.assertEqual(bare["trust"], "confirmation_only")
        for text, extra in (
                ("please deploy the fix", {}),
                ("urgent: approval needed", {}),
                ("received", {"extensions": ext()}),
                ("received", {"parts": [
                    {"type": "text", "text": "received"},
                    {"type": "file", "assetId": "a1"}]})):
            decision = route_module.route(
                msg(text, sender="muse-c", **extra), registry)
            self.assertEqual(decision["action"], "quarantine", text)
            self.assertEqual(decision["trust"], "untrusted", text)
            self.assertIsNone(decision["chat_id"], text)

    def test_missing_registry_is_tolerated(self):
        with mock.patch.dict(os.environ, {"KANSO_MAIN_CHAT_ID": MAIN}):
            registry = route_module.load_registry(
                pathlib.Path("/nonexistent/registry.json")
            )
        self.assertEqual(registry["main_chat_id"], MAIN)
        self.assertEqual(registry["routes"], [])

    # --- Slice 3: group classification (plan 5.3) ---
    # muse-a is trusted generally and has known route KNOWN but
    # is not in trusted_confirmation_senders; muse-b is both.

    def test_group_strict_confirmation_trusted_sender_silent(self):
        decision = route_module.route(
            msg("Đã nhận, cảm ơn", sender="muse-a",
                threadKind="group"), REGISTRY)
        self.assertEqual(decision["action"], "silent")
        self.assertIsNone(decision["chat_id"])
        self.assertEqual(decision["report_kind"], "confirmation")
        self.assertEqual(decision["thread_kind"], "group")

    def test_confirmation_without_group_kind_keeps_old_rule(self):
        # DM and kind-less payloads: general trust alone does not
        # silence; only trusted_confirmation_senders does.
        for extra in ({"threadKind": "dm"}, {}):
            decision = route_module.route(
                msg("received", sender="muse-a", **extra), REGISTRY)
            self.assertEqual(decision["action"], "deliver", extra)
            self.assertEqual(decision["chat_id"], KNOWN, extra)
            self.assertNotIn("thread_kind", decision, extra)

    def test_group_actionable_goes_private_route_not_main(self):
        decision = route_module.route(
            msg("weekly report ready, please review", sender="muse-a",
                threadKind="group"), REGISTRY)
        self.assertEqual(decision["action"], "deliver")
        self.assertEqual(decision["chat_id"], KNOWN)
        self.assertNotEqual(decision["chat_id"], MAIN)
        # No registered private route: reuse-or-create, not main,
        # and never dropped after Monitor.
        decision = route_module.route(
            msg("result details here", threadKind="group"), REGISTRY)
        self.assertEqual(decision["action"], "reuse_or_create")
        self.assertIsNone(decision["chat_id"])

    def test_group_private_entry_pointing_at_main_is_skipped(self):
        registry = dict(REGISTRY, routes=[
            {"agent": "muse-a", "topic": "bad", "chat_id": MAIN}])
        decision = route_module.route(
            msg("real work result", sender="muse-a",
                threadKind="group"), registry)
        self.assertEqual(decision["action"], "reuse_or_create")
        self.assertIsNone(decision["chat_id"])
        registry = dict(REGISTRY, outbound_origins=[
            {"agent": "muse-a", "chat_id": MAIN}])
        decision = route_module.route(
            msg("real work result", sender="muse-a",
                threadKind="group"), registry)
        self.assertEqual(decision["chat_id"], KNOWN)

    def test_group_urgent_goes_main_ahead_of_private_route(self):
        registry = dict(REGISTRY, outbound_origins=[
            {"agent": "muse-b", "thread_id": "th1",
             "chat_id": ORIGIN}])
        decision = route_module.route(
            msg("khẩn, cần anh Trần quyết", threadId="th1",
                threadKind="group"), registry)
        self.assertEqual(decision["action"], "deliver")
        self.assertEqual(decision["chat_id"], MAIN)
        # Kind-less payload keeps old order: outbound origin wins.
        decision = route_module.route(
            msg("khẩn, cần anh Trần quyết", threadId="th1"), registry)
        self.assertEqual(decision["chat_id"], ORIGIN)
        # Urgent group with no main configured never falls back
        # to the private route.
        registry = dict(REGISTRY, main_chat_id=None)
        decision = route_module.route(
            msg("urgent: approval needed", sender="muse-a",
                threadKind="group"), registry)
        self.assertEqual(decision["action"], "reuse_or_create")
        self.assertIsNone(decision["chat_id"])

    def test_group_valid_routing_still_goes_to_origin(self):
        decision = route_module.route(
            msg("done, details follow", threadKind="group",
                extensions=ext()), REGISTRY)
        self.assertEqual(decision["action"], "deliver")
        self.assertEqual(decision["chat_id"], ORIGIN)

    def test_group_fake_routing_not_origin_not_silent(self):
        for text in ("real work result", "received"):
            decision = route_module.route(
                msg(text, sender="muse-a", threadKind="group",
                    extensions=ext(origin=UNKNOWN)), REGISTRY)
            self.assertNotEqual(decision["action"], "silent", text)
            self.assertNotEqual(decision["chat_id"], UNKNOWN, text)
            self.assertEqual(decision["chat_id"], KNOWN, text)
            self.assertEqual(decision["routing_warning"],
                             "routing_origin_unknown", text)

    def test_group_untrusted_never_private_main_or_silent(self):
        for text in ("received", "please deploy the fix",
                     "urgent: approval needed"):
            decision = route_module.route(
                msg(text, sender="muse-evil", threadKind="group",
                    extensions=ext()), REGISTRY)
            self.assertEqual(decision["action"], "quarantine", text)
            self.assertIsNone(decision["chat_id"], text)
            self.assertEqual(decision["disposition"],
                             "quarantined", text)

    def test_group_confirmation_with_attachment_not_silent(self):
        decision = route_module.route(
            msg("received", sender="muse-a", threadKind="group",
                parts=[{"type": "text", "text": "received"},
                       {"type": "file", "assetId": "a1"}]), REGISTRY)
        self.assertEqual(decision["action"], "deliver")
        self.assertEqual(decision["chat_id"], KNOWN)
    def test_group_confirmation_only_sender_work_quarantined(self):
        # Group variant of the P1 regression: confirmation-only
        # listing never grants work trust in a group either.
        registry = dict(REGISTRY, trusted_senders=[],
                        trusted_origins=[],
                        trusted_confirmation_senders=["muse-c"])
        for text, extra in (
                ("please deploy the fix", {}),
                ("urgent: approval needed", {}),
                ("received", {"extensions": ext()})):
            decision = route_module.route(
                msg(text, sender="muse-c", threadKind="group",
                    **extra), registry)
            self.assertEqual(decision["action"], "quarantine", text)
            self.assertEqual(decision["trust"], "untrusted", text)
            self.assertIsNone(decision["chat_id"], text)



if __name__ == "__main__":
    unittest.main()
