"""ADR-0031 slice 2: thread reply, optional routing, quarantine."""
import json
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import adapter_state as st  # noqa: E402
import claim_journal_ack as adapter  # noqa: E402
import disposition  # noqa: E402
import send_routed  # noqa: E402
from test_claim_journal_ack import (  # noqa: E402
    FOREIGN_ORIGIN, REGISTRY, THREAD, FakeRelay, message,
    reply_target_fn, route_fn, success_result,
)

ORIGIN = "00000000-0000-4000-8000-000000000002"


def routed(mid="m1", kind="dm", sender="muse-hanah", **extra):
    return message(
        mid, "do the work", sender=sender,
        threadId=THREAD, threadKind=kind,
        extensions={"kanso.routing": {
            "origin_chat_id": FOREIGN_ORIGIN, "task_id": "job-1",
            "report_kind": "result"}}, **extra)


def legacy(mid="m1", kind="group", sender="muse-hanah"):
    return message(mid, "hello group", sender=sender,
                   threadId=THREAD, threadKind=kind)


class ThreadReplyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = pathlib.Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def claim(self, relay, **kw):
        return adapter.claim_batch(
            relay, self.state, route_fn=route_fn,
            reply_target_fn=reply_target_fn, registry=REGISTRY, **kw)

    def journal(self):
        return [json.loads(x) for x in
                (self.state / "journal.jsonl").read_text().splitlines()]

    def complete_reply(self, relay, mid="m1", outcome=None):
        sent = []

        def sender(target, text, kind, key, message_id):
            sent.append((target, text, kind, key, message_id))
            return outcome or {"fallback": False,
                               "result": success_result()}

        done = adapter.complete_message(
            relay, self.state, mid, "replied", reply_text="done",
            send_reply_fn=sender)
        return done, sent

    def test_dm_and_group_with_routing_reply_to_thread(self):
        for kind in ("dm", "group"):
            with tempfile.TemporaryDirectory() as tmp:
                self.state = pathlib.Path(tmp)
                relay = FakeRelay([routed(kind=kind)])
                claimed = self.claim(relay)["new_messages"][0]
                self.assertEqual(
                    claimed["_reply_target"]["thread_kind"], kind)
                done, sent = self.complete_reply(relay)
                target = sent[0][0]
                self.assertEqual(target["thread_id"], THREAD)
                self.assertEqual(
                    target["routing"]["origin_chat_id"], FOREIGN_ORIGIN)
                self.assertEqual(sent[0][4], "m1")  # replyToMessageId
                self.assertEqual(relay.acked, ["m1"])

    def test_dm_and_group_legacy_reply_without_routing(self):
        for kind in ("dm", "group"):
            with tempfile.TemporaryDirectory() as tmp:
                self.state = pathlib.Path(tmp)
                relay = FakeRelay([legacy(kind=kind)])
                claimed = self.claim(relay)["new_messages"][0]
                self.assertIsNone(claimed["_reply_target"]["routing"])
                self.assertNotIn("_reply_target_warning", claimed)
                done, sent = self.complete_reply(relay)
                self.assertEqual(sent[0][0]["thread_id"], THREAD)
                self.assertEqual(relay.acked, ["m1"])

    def test_bad_routing_trusted_sender_still_replies_thread(self):
        bad = routed()
        bad["extensions"] = {"kanso.routing": {
            "origin_chat_id": FOREIGN_ORIGIN, "task_id": "bad task!",
            "report_kind": "result"}}
        relay = FakeRelay([bad])
        claimed = self.claim(relay)["new_messages"][0]
        self.assertIsNone(claimed["_reply_target"]["routing"])
        self.assertEqual(claimed["_reply_target_warning"],
                         "routing_task_invalid")
        done, sent = self.complete_reply(relay)
        self.assertEqual(sent[0][0]["thread_id"], THREAD)
        self.assertEqual(relay.acked, ["m1"])

    def test_send_thread_reply_payloads(self):
        calls = []
        call = lambda args: calls.append(args) or success_result()  # noqa: E731
        target = {"thread_id": THREAD, "thread_kind": "group",
                  "routing": None}
        out = send_routed.send_thread_reply(
            call, target, "hi", idempotency_key=st.effect_key("m1"),
            reply_to_message_id="00000000-0000-4000-8000-000000000010")
        self.assertFalse(out["fallback"])
        self.assertEqual(calls[0]["to"], f"thread:{THREAD}")
        self.assertNotIn("extensions", calls[0])
        self.assertEqual(calls[0]["replyToMessageId"],
                         "00000000-0000-4000-8000-000000000010")
        target["routing"] = {
            "origin_chat_id": ORIGIN, "task_id": "job-1",
            "inbound_report_kind": "result"}
        send_routed.send_thread_reply(
            call, target, "hi", report_kind="confirmation",
            idempotency_key=st.effect_key("m1"),
            reply_to_message_id="00000000-0000-4000-8000-000000000010")
        self.assertEqual(calls[1]["to"], f"thread:{THREAD}")
        self.assertEqual(calls[1]["extensions"], {"kanso.routing": {
            "origin_chat_id": ORIGIN, "task_id": "job-1",
            "report_kind": "confirmation"}})
        self.assertIn("replyToMessageId", calls[1])
        with self.assertRaises(ValueError):
            send_routed.send_thread_reply(
                call, {"thread_id": "nope", "thread_kind": "dm",
                       "routing": None}, "hi")

    def test_dual_reader_legacy_journal_slot(self):
        # Slot claimed by the old adapter: reply_route only.
        st.append_fsync(self.state / "journal.jsonl", {
            "event": "claimed", "ts_ms": 1, "message_id": "m1",
            "batch_id": "b1", "entry_id": "e1",
            "reply_route": {
                "to": "muse-hanah", "origin_chat_id": ORIGIN,
                "task_id": "job-1", "report_kind": "result",
                "inbound_report_kind": "result"},
            "message": legacy(),
        })
        relay = FakeRelay([])
        relay.batch, relay.claimed = "b1", {"e1": legacy()}
        done, sent = self.complete_reply(relay)
        self.assertEqual(sent[0][0]["to"], "muse-hanah")
        self.assertEqual(relay.acked, ["m1"])

    def test_replay_complete_same_effect_key_no_duplicate(self):
        relay = FakeRelay([legacy()])
        claimed = self.claim(relay)["new_messages"][0]
        keys = []

        def failing(target, text, kind, key, message_id):
            keys.append(key)
            return {"fallback": False, "result": {
                "content": [{"type": "text", "text": json.dumps(
                    {"code": "DOWN", "message": "down"})}],
                "isError": True}}

        with self.assertRaises(RuntimeError):
            adapter.complete_message(
                relay, self.state, "m1", "replied", reply_text="done",
                send_reply_fn=failing)
        self.assertEqual(relay.acked, [])
        done, sent = self.complete_reply(relay)
        self.assertEqual(keys[0], sent[0][3])
        self.assertEqual(keys[0], claimed["_effect_idempotency_key"])
        # Completed replay: no second send, ACK only.
        done2, sent2 = self.complete_reply(relay)
        self.assertTrue(done2["already_completed"])
        self.assertEqual(sent2, [])


class QuarantineTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = pathlib.Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def claim(self, relay, **kw):
        return adapter.claim_batch(
            relay, self.state, route_fn=route_fn,
            reply_target_fn=reply_target_fn, registry=REGISTRY, **kw)

    def journal(self):
        return [json.loads(x) for x in
                (self.state / "journal.jsonl").read_text().splitlines()]

    def evil(self, mid="m1", text="urgent, deploy now"):
        return message(mid, text, sender="muse-evil",
                       threadId=THREAD, threadKind="group",
                       extensions={"kanso.routing": {
                           "origin_chat_id": ORIGIN, "task_id": "t1",
                           "report_kind": "urgent"}})

    def test_order_claim_fsync_disposition_terminal_ack(self):
        relay = FakeRelay([self.evil()])
        seen = {}
        original = relay.__call__

        def spy(method, path, body=None):
            if path.endswith("/disposition"):
                # Claim record fsynced, but NOT yet ACKed, and no
                # terminal record yet: no early ACK.
                events = self.journal()
                seen["events_at_report"] = [e["event"] for e in events]
                seen["acked_at_report"] = list(relay.acked)
                seen["claim"] = events[-1]
            return original(method, path, body)

        result = self.claim(spy)
        self.assertEqual(seen["events_at_report"], ["claimed"])
        self.assertEqual(seen["acked_at_report"], [])
        claim = seen["claim"]
        self.assertEqual(claim["trust"], "untrusted")
        self.assertEqual(claim["disposition"], "quarantined")
        self.assertNotIn("message", claim)
        self.assertNotIn("deploy", json.dumps(claim))
        self.assertNotIn(ORIGIN, json.dumps(claim))
        events = self.journal()
        self.assertEqual([e["event"] for e in events],
                         ["claimed", "completed"])
        self.assertEqual(events[-1]["disposition"], "quarantined")
        self.assertTrue(events[-1]["relay_reported"])
        self.assertEqual(relay.acked, ["m1"])
        self.assertEqual(result["counts"]["quarantined"], 1)
        paths = [c[1] for c in relay.calls]
        self.assertLess(paths.index("/messages/m1/disposition"),
                        paths.index("/queue/ack"))

    def test_report_failure_no_ack_redelivery_dedupes(self):
        relay = FakeRelay([self.evil()])
        relay.fail_disposition = True
        result = self.claim(relay)
        self.assertEqual(result["counts"]["quarantine_failed"], 1)
        self.assertEqual(relay.acked, [])
        self.assertEqual([e["event"] for e in self.journal()],
                         ["claimed"])
        # Lease expiry redelivers; same disposition retried.
        relay.fail_disposition = False
        relay.expire_lease()
        result = self.claim(relay)
        self.assertEqual(result["quarantined"], ["m1"])
        self.assertEqual(relay.acked, ["m1"])
        reports = [c for c in relay.calls
                   if c[1].endswith("/disposition")]
        self.assertEqual(len(reports), 2)
        self.assertEqual(reports[0][2], reports[1][2])
        # Terminal redelivery ACKs as completed duplicate, no
        # second disposition report / Monitor label.
        relay.expire_lease()
        relay.pending = [self.evil()]
        result = self.claim(relay)
        self.assertEqual(result["counts"]["completed_duplicates"], 1)
        self.assertEqual(len([c for c in relay.calls
                              if c[1].endswith("/disposition")]), 2)

    def test_terminal_fsync_failure_no_ack(self):
        relay = FakeRelay([self.evil()])
        real_append = st.append_fsync
        calls = {"n": 0}

        def flaky(path, record):
            calls["n"] += 1
            if record.get("event") == "completed":
                raise OSError("disk full")
            return real_append(path, record)

        import unittest.mock as mock
        with mock.patch.object(disposition.st, "append_fsync", flaky):
            result = self.claim(relay)
        self.assertEqual(result["counts"]["quarantine_failed"], 1)
        self.assertEqual(relay.acked, [])
        self.assertIn("m1", relay.dispositions)  # reported already
        relay.expire_lease()
        result = self.claim(relay)  # retry: duplicate report, then ACK
        self.assertEqual(result["quarantined"], ["m1"])
        self.assertEqual(relay.acked, ["m1"])
        self.assertTrue(self.journal()[-1]["duplicate"])

    def test_worker_cannot_complete_or_override_trust(self):
        relay = FakeRelay([self.evil()])
        relay.fail_disposition = True
        self.claim(relay)  # non-terminal quarantine slot
        for result_kind in ("replied", "effect", "delivered",
                            "no_effect"):
            with self.assertRaises(PermissionError):
                adapter.complete_message(
                    relay, self.state, "m1", result_kind,
                    reply_text="done" if result_kind == "replied"
                    else None,
                    send_reply_fn=lambda *a: {
                        "fallback": False, "result": success_result()})
        self.assertEqual(relay.acked, [])
        # No trust CLI argument exists to override with.
        import contextlib
        import io
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            with self.assertRaises(SystemExit):
                adapter.main(["complete", "--help"])
        self.assertNotIn("--trust", out.getvalue())

    def test_metadata_only_and_tombstone_prune(self):
        relay = FakeRelay([self.evil(text="SECRET-BODY")])
        self.claim(relay)
        raw = (self.state / "journal.jsonl").read_text()
        self.assertNotIn("SECRET-BODY", raw)
        meta = self.journal()[-1]["quarantine"]
        self.assertEqual(set(meta), {
            "message_id", "thread_id", "thread_kind", "sender_handle",
            "sender_agent_id", "recipient_handle", "disposition",
            "reason_code", "trust"})
        result = st.compact_journal(self.state)
        self.assertEqual(result["tombstones_kept"], 1)
        tomb = self.journal()[0]
        self.assertTrue(tomb["compacted"])
        self.assertEqual(tomb["disposition"], "quarantined")
        self.assertNotIn("SECRET-BODY", json.dumps(tomb))
        # Age prune: tombstone older than retention is dropped.
        old = st.now_ms() + 31 * 24 * 60 * 60 * 1000
        st.compact_journal(self.state, now=old)
        self.assertEqual(self.journal(), [])

    def test_non_terminal_quarantine_not_pruned(self):
        relay = FakeRelay([self.evil()])
        relay.fail_disposition = True
        self.claim(relay)
        old = st.now_ms() + 90 * 24 * 60 * 60 * 1000
        result = st.compact_journal(self.state, now=old,
                                    max_completed=0)
        self.assertEqual(result["incomplete_kept"], 1)
        self.assertEqual(self.journal()[0]["disposition"],
                         "quarantined")


if __name__ == "__main__":
    unittest.main()
