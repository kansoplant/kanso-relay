import json
import pathlib
import sys
import unittest
import uuid

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import send_routed  # noqa: E402

ORIGIN = "00000000-0000-4000-8000-000000000002"


def success_result(status="queued"):
    payload = {
        "messageId": "00000000-0000-4000-8000-000000000010",
        "threadId": "00000000-0000-4000-8000-000000000011",
        "duplicate": False, "contentFormat": "canonical_v1",
        "contentSchemaVersion": 1,
        "createdAt": "2026-12-24T00:00:00.000Z",
        "expiresAt": "2026-12-31T00:00:00.000Z"}
    if status is not Ellipsis:
        payload["status"] = status
    return {"content": [{"type": "text", "text": json.dumps(payload)}],
            "isError": False}


def error_result(message):
    return {"content": [{"type": "text", "text": json.dumps({
        "code": "VALIDATION_ERROR", "message": message})}],
        "isError": True}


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
            lambda args: calls.append(args) or success_result(),
            "muse-b", ORIGIN, "t1", "result", "done",
        )
        self.assertFalse(outcome["fallback"])
        self.assertEqual(len(calls), 1)

    def test_only_live_message_statuses_are_success(self):
        for status in ("queued", "delivered", "acked"):
            with self.subTest(status=status):
                self.assertTrue(send_routed.is_success_result(
                    success_result(status)))
        # Replay after a crash can return the original message in a
        # terminal state; that is not a live reply and must fail
        # closed, as must unknown, missing or non-string statuses.
        for status in ("expired", "dead_letter", "sent", "", None, 1,
                       Ellipsis):
            with self.subTest(status=status):
                self.assertFalse(send_routed.is_success_result(
                    success_result(status)))

    def test_extension_rejection_falls_back_to_marker(self):
        calls = []

        def call(args):
            calls.append(args)
            if len(calls) == 1:
                return error_result(
                    "unknown_extension_key: kanso.routing")
            return success_result()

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
            or error_result("extension processing failed"),
            "muse-b", ORIGIN, "t1", "result", "done",
        )
        self.assertFalse(outcome["fallback"])
        self.assertEqual(len(calls), 1)

    def test_effect_idempotency_key_reused_on_fallback(self):
        calls = []

        def call(args):
            calls.append(args)
            if len(calls) == 1:
                return error_result("unknown_extension_key")
            return success_result()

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
                send_routed.send(lambda a: success_result(), *args)

    def test_non_uuid_idempotency_key_rejected(self):
        calls = []
        with self.assertRaises(ValueError):
            send_routed.send(
                lambda args: calls.append(args) or success_result(),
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
            lambda args: calls.append(args) or success_result(),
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
            return (error_result("unknown_extension_key")
                    if len(calls) == 1 else success_result())

        outcome = send_routed.send_reply(
            call, reply_route, "done",
            idempotency_key="12345678-1234-5678-1234-567812345678")
        self.assertTrue(outcome["fallback"])
        self.assertEqual([c["idempotencyKey"] for c in calls],
                         ["12345678-1234-5678-1234-567812345678"] * 2)
        with self.assertRaises(ValueError):
            send_routed.send_reply(
                lambda a: success_result(), {"to": "muse-hanah"}, "done")

    def test_make_call_requires_zero_exit_and_success_shape(self):
        import subprocess
        from unittest import mock

        def run_case(returncode, stdout):
            completed = subprocess.CompletedProcess(
                [], returncode, stdout=stdout, stderr="")
            with mock.patch.object(
                    send_routed.subprocess, "run",
                    return_value=completed):
                return send_routed.make_call("client.py", "token")({})

        # Success-looking JSON on a failed process is not success.
        result = run_case(1, json.dumps(success_result()))
        self.assertEqual(result["error"], "mcp_client_failed")
        self.assertTrue(result["isError"])
        # Broken JSON and wrong shapes on exit 0 are not success.
        for stdout in ("not-json", "[]", '{"ok": true}',
                       '{"isError": false, "content": []}',
                       '{"isError": true, "content": []}'):
            result = run_case(0, stdout)
            self.assertTrue(result["isError"], stdout)
            self.assertFalse(send_routed.is_success_result(result))
        # A valid isError result on exit 1 is preserved so the
        # explicit extension-rejection fallback can still run.
        rejected = error_result("unknown_extension_key: kanso.routing")
        self.assertEqual(run_case(1, json.dumps(rejected)), rejected)
        self.assertTrue(send_routed.is_extension_rejection(rejected))
        # The client's bounded local error is preserved too.
        local = {"isError": True, "error": "token_file_missing"}
        self.assertEqual(run_case(1, json.dumps(local)), local)
        # Exact success shape on exit 0 passes through.
        self.assertEqual(
            run_case(0, json.dumps(success_result())), success_result())
        # A terminal replay status on exit 0 is converted to the
        # bounded local error, never passed through as success.
        for status in ("expired", "dead_letter"):
            result = run_case(0, json.dumps(success_result(status)))
            self.assertEqual(result["error"], "mcp_client_invalid_result")
            self.assertFalse(send_routed.is_success_result(result))

    def test_other_errors_never_resend(self):
        calls = []
        outcome = send_routed.send(
            lambda args: calls.append(args)
            or error_result("recipient not found"),
            "muse-b", ORIGIN, "t1", "result", "done",
        )
        self.assertFalse(outcome["fallback"])
        self.assertEqual(len(calls), 1)
        self.assertTrue(outcome["result"]["isError"])


if __name__ == "__main__":
    unittest.main()
