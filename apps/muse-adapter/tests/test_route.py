import os
import pathlib
import sys
import unittest
from unittest import mock

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import route as route_module  # noqa: E402

MAIN = "00000000-0000-4000-8000-000000000001"
ORIGIN = "00000000-0000-4000-8000-000000000002"
KNOWN = "00000000-0000-4000-8000-000000000003"
REGISTRY = {
    "main_chat_id": MAIN,
    "routes": [{"agent": "muse-a", "topic": "topic-a", "chat_id": KNOWN}],
    "outbound_origins": [],
}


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
                "done",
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

    def test_missing_registry_is_tolerated(self):
        with mock.patch.dict(os.environ, {"KANSO_MAIN_CHAT_ID": MAIN}):
            registry = route_module.load_registry(
                pathlib.Path("/nonexistent/registry.json")
            )
        self.assertEqual(registry["main_chat_id"], MAIN)
        self.assertEqual(registry["routes"], [])


if __name__ == "__main__":
    unittest.main()
