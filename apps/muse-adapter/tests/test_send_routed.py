import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import send_routed  # noqa: E402

ORIGIN = "00000000-0000-4000-8000-000000000002"


class SendRoutedTest(unittest.TestCase):
    def test_payload_carries_kanso_routing_extension(self):
        payload = send_routed.build_payload(
            "muse-b", ORIGIN, "t1", "result", "done"
        )
        self.assertEqual(
            payload["extensions"],
            {
                "kanso.routing": {
                    "origin_chat_id": ORIGIN,
                    "task_id": "t1",
                    "report_kind": "result",
                }
            },
        )
        self.assertEqual(payload["parts"], [{"type": "text", "text": "done"}])
        self.assertTrue(payload["idempotencyKey"])

    def test_success_sends_once(self):
        calls = []
        outcome = send_routed.send(
            lambda args: calls.append(args) or {"ok": True},
            "muse-b", ORIGIN, "t1", "result", "done",
        )
        self.assertFalse(outcome["fallback"])
        self.assertEqual(len(calls), 1)

    def test_extension_rejection_falls_back_to_marker(self):
        calls = []

        def call(args):
            calls.append(args)
            if len(calls) == 1:
                return {
                    "isError": True,
                    "content": "extension kanso.routing not registered",
                }
            return {"ok": True}

        outcome = send_routed.send(
            call, "muse-b", ORIGIN, "t1", "confirmation", "received"
        )
        self.assertTrue(outcome["fallback"])
        self.assertEqual(len(calls), 2)
        self.assertIn(f"origin_chat_id={ORIGIN}", calls[1]["text"])
        self.assertNotIn("extensions", calls[1])

    def test_other_errors_never_resend(self):
        calls = []
        outcome = send_routed.send(
            lambda args: calls.append(args)
            or {"isError": True, "content": "recipient not found"},
            "muse-b", ORIGIN, "t1", "result", "done",
        )
        self.assertFalse(outcome["fallback"])
        self.assertEqual(len(calls), 1)
        self.assertTrue(outcome["result"]["isError"])


if __name__ == "__main__":
    unittest.main()
