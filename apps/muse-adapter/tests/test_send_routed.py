import pathlib
import sys
import unittest
import uuid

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
        uuid.UUID(payload["idempotencyKey"])  # must be a UUID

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
                    "content": "unknown_extension_key: kanso.routing",
                }
            return {"ok": True}

        outcome = send_routed.send(
            call, "muse-b", ORIGIN, "t1", "confirmation", "received"
        )
        self.assertTrue(outcome["fallback"])
        self.assertEqual(len(calls), 2)
        self.assertIn(f"origin_chat_id={ORIGIN}", calls[1]["text"])
        self.assertNotIn("extensions", calls[1])

    def test_generic_extension_error_never_resends(self):
        calls = []
        outcome = send_routed.send(
            lambda args: calls.append(args)
            or {"isError": True, "content": "extension processing failed"},
            "muse-b", ORIGIN, "t1", "result", "done",
        )
        self.assertFalse(outcome["fallback"])
        self.assertEqual(len(calls), 1)

    def test_effect_idempotency_key_reused_on_fallback(self):
        calls = []

        def call(args):
            calls.append(args)
            if len(calls) == 1:
                return {"isError": True,
                        "content": "unknown_extension_key"}
            return {"ok": True}

        send_routed.send(call, "muse-b", ORIGIN, "t1", "result", "done",
                         idempotency_key="12345678-1234-5678-1234-567812345678")
        self.assertEqual(
            [c["idempotencyKey"] for c in calls],
            ["12345678-1234-5678-1234-567812345678"] * 2)

    def test_strict_input_validation(self):
        for args in [("Bad Handle", ORIGIN, "t1", "result", "x"),
                     ("muse-b", "nope", "t1", "result", "x"),
                     ("muse-b", ORIGIN, "bad task", "result", "x"),
                     ("muse-b", ORIGIN, "t1", "explode", "x"),
                     ("muse-b", ORIGIN, "t1", "result", "")]:
            with self.assertRaises(ValueError):
                send_routed.send(lambda a: {"ok": True}, *args)

    def test_non_uuid_idempotency_key_rejected(self):
        calls = []
        with self.assertRaises(ValueError):
            send_routed.send(
                lambda args: calls.append(args) or {"ok": True},
                "muse-b", ORIGIN, "t1", "result", "done",
                idempotency_key="adapter-0123456789abcdef")
        self.assertEqual(calls, [])  # rejected before any send

    def test_send_reply_preserves_journal_envelope(self):
        calls = []
        reply_route = {
            "to": "muse-hanah", "origin_chat_id": ORIGIN,
            "task_id": "job-1", "report_kind": "result",
            "inbound_report_kind": "result"}
        outcome = send_routed.send_reply(
            lambda args: calls.append(args) or {"ok": True},
            reply_route, "done", report_kind="confirmation",
            idempotency_key="12345678-1234-5678-1234-567812345678")
        self.assertFalse(outcome["fallback"])
        self.assertEqual(calls[0]["to"], "muse-hanah")
        self.assertEqual(calls[0]["extensions"], {"kanso.routing": {
            "origin_chat_id": ORIGIN, "task_id": "job-1",
            "report_kind": "confirmation"}})
        self.assertEqual(calls[0]["schemaVersion"], 1)

    def test_send_reply_fallback_same_key_and_invalid_route(self):
        calls = []
        reply_route = {
            "to": "muse-hanah", "origin_chat_id": ORIGIN,
            "task_id": "job-1", "report_kind": "result",
            "inbound_report_kind": "result"}

        def call(args):
            calls.append(args)
            return ({"isError": True, "content": "unknown_extension_key"}
                    if len(calls) == 1 else {"ok": True})

        outcome = send_routed.send_reply(
            call, reply_route, "done",
            idempotency_key="12345678-1234-5678-1234-567812345678")
        self.assertTrue(outcome["fallback"])
        self.assertEqual([c["idempotencyKey"] for c in calls],
                         ["12345678-1234-5678-1234-567812345678"] * 2)
        with self.assertRaises(ValueError):
            send_routed.send_reply(
                lambda a: {"ok": True}, {"to": "muse-hanah"}, "done")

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
