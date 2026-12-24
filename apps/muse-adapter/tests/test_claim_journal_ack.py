import json
import pathlib
import sys
import tempfile
import unittest
import uuid

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import adapter_state as st  # noqa: E402
import claim_journal_ack as adapter  # noqa: E402
import renewer  # noqa: E402

ORIGIN = "00000000-0000-4000-8000-000000000002"
REGISTRY = {
    "main_chat_id": "00000000-0000-4000-8000-000000000001",
    "trusted_senders": ["muse-hanah"],
    "trusted_origins": [{"agent": "muse-hanah", "chat_id": ORIGIN}],
    "routes": [], "outbound_origins": [],
}


def route_fn(message):
    import route as route_module

    return route_module.route(message, REGISTRY)


def message(mid, text="hello", sender="muse-b", **extra):
    base = {"id": mid, "sender": {"handle": sender},
            "parts": [{"type": "text", "text": text}]}
    base.update(extra)
    return base


def confirmation(mid):
    return message(
        mid, "received", sender="muse-hanah",
        extensions={"kanso.routing": {
            "origin_chat_id": ORIGIN, "task_id": "t1",
            "report_kind": "confirmation"}},
    )


class FakeRelay:
    """Stateful stub queue: claim leases, ack removes, expire requeues."""

    def __init__(self, messages):
        self.pending = list(messages)
        self.claimed = {}  # entry_id -> message
        self.batch = None
        self.calls = []
        self.acked = []
        self.fail_ack = False
        self._seq = 0

    def __call__(self, method, path, body=None):
        self.calls.append((method, path, body))
        if path == "/queue/claim":
            self._seq += 1
            self.batch = f"b{self._seq}"
            entries, messages = [], []
            for msg in self.pending:
                entry = f"e{self._seq}-{msg['id']}"
                self.claimed[entry] = msg
                entries.append({"id": entry, "messageId": msg["id"]})
                messages.append(msg)
            self.pending = []
            return {"batchId": self.batch if messages else None,
                    "entries": entries, "messages": messages}
        if path == "/queue/ack":
            if self.fail_ack:
                raise ConnectionError("ack unreachable secret-content")
            acked, missing = [], []
            for entry in body["entryIds"]:
                if entry in self.claimed and body["batchId"] == self.batch:
                    acked.append(entry)
                    self.acked.append(self.claimed.pop(entry)["id"])
                else:
                    missing.append(entry)
            return {"acked": acked, "missing": missing}
        if path == "/queue/renew":
            if body["batchId"] != self.batch or not self.claimed:
                raise RuntimeError("lease expired")
            return {"batchId": self.batch, "leaseSeconds": 300,
                    "renewed": list(self.claimed), "notRenewable": []}
        if path.startswith("/queue?"):
            return {"total": len(self.pending), "data": []}
        raise AssertionError(path)

    def expire_lease(self):
        self.pending = list(self.claimed.values()) + self.pending
        self.claimed = {}
        self.batch = None


class ClaimCompleteTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = pathlib.Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def claim(self, relay, **kw):
        return adapter.claim_batch(relay, self.state, route_fn=route_fn, **kw)

    def crash(self, relay):
        """Worker + renewer die: busy PID dead, lease expires."""
        busy = st.read_busy(self.state)
        if busy:
            busy["pid"] = 999999
            st.atomic_write_json(self.state / "busy.json", busy)
        relay.expire_lease()

    def metrics(self):
        return [json.loads(line) for line in
                (self.state / "metrics.jsonl").read_text().splitlines()]

    def test_no_ack_until_durable_complete(self):
        relay = FakeRelay([message("m1")])
        result = self.claim(relay)
        self.assertEqual(result["acked_immediately"], [])
        self.assertEqual(relay.acked, [])  # claimed, NOT acked
        self.assertEqual(result["pending_completion"], ["m1"])
        done = adapter.complete_message(relay, self.state, "m1")
        self.assertEqual(relay.acked, ["m1"])
        self.assertEqual(done["remaining_in_batch"], 0)
        self.assertFalse((self.state / "busy.json").exists())

    def test_confirmation_acked_immediately_no_effect(self):
        relay = FakeRelay([confirmation("m1"), message("m2")])
        result = self.claim(relay)
        self.assertEqual(relay.acked, ["m1"])
        self.assertEqual(result["counts"]["confirmations"], 1)
        self.assertEqual(result["pending_completion"], ["m2"])

    def test_untrusted_confirmation_not_silenced_or_acked(self):
        evil = message("m1", "received", sender="muse-evil",
                       extensions={"kanso.routing": {
                           "origin_chat_id": ORIGIN, "task_id": "t1",
                           "report_kind": "confirmation"}})
        relay = FakeRelay([evil])
        result = self.claim(relay)
        self.assertEqual(relay.acked, [])
        self.assertEqual(result["pending_completion"], ["m1"])
        self.assertEqual(
            result["new_messages"][0]["_route"]["routing_warning"],
            "routing_sender_untrusted")

    def test_crash_after_journal_resumes_not_lost(self):
        relay = FakeRelay([message("m1")])
        self.claim(relay)  # crash before any effect/complete
        self.crash(relay)
        result = self.claim(relay)
        self.assertEqual(result["counts"]["resumed"], 1)
        self.assertTrue(result["new_messages"][0]["_resumed"])
        adapter.complete_message(relay, self.state, "m1")
        self.assertEqual(relay.acked, ["m1"])

    def test_crash_after_effect_before_complete_bounded_duplicate(self):
        effects = {}

        def effect(msg):
            key = msg["_effect_idempotency_key"]
            effects.setdefault(key, []).append(msg["id"])
            return len(effects[key]) == 1  # downstream dedupes by key

        relay = FakeRelay([message("m1")])
        first = self.claim(relay)["new_messages"][0]
        self.assertTrue(effect(first))  # effect, then crash: no complete
        self.crash(relay)
        second = self.claim(relay)["new_messages"][0]
        self.assertEqual(first["_effect_idempotency_key"],
                         second["_effect_idempotency_key"])
        # Relay MCP requires a UUID idempotencyKey (Codex P1).
        parsed = uuid.UUID(first["_effect_idempotency_key"])
        self.assertEqual(parsed.version, 5)
        self.assertFalse(effect(second))  # replay deduped downstream
        self.assertEqual(sum(len(v) for v in effects.values()), 2)
        adapter.complete_message(relay, self.state, "m1")
        self.assertEqual(relay.acked, ["m1"])  # exactly one ACK/effect

    def test_crash_after_complete_before_ack_no_re_effect(self):
        relay = FakeRelay([message("m1")])
        self.claim(relay)
        relay.fail_ack = True
        with self.assertRaises(ConnectionError):
            adapter.complete_message(relay, self.state, "m1")
        relay.fail_ack = False
        self.crash(relay)  # redelivery of completed message
        result = self.claim(relay)
        self.assertEqual(result["new_messages"], [])  # no reprocess
        self.assertEqual(result["counts"]["completed_duplicates"], 1)
        self.assertEqual(relay.acked, ["m1"])

    def test_crash_before_journal_redelivers(self):
        relay = FakeRelay([message("m1")])
        relay("POST", "/queue/claim", {})  # claimed, crash pre-journal
        self.crash(relay)
        result = self.claim(relay)
        self.assertEqual(result["counts"]["new"], 1)
        self.assertEqual(relay.acked, [])

    def test_torn_journal_tail_ignored_not_acked(self):
        relay = FakeRelay([message("m1")])
        self.claim(relay)
        with open(self.state / "journal.jsonl", "a") as handle:
            handle.write('{"event":"completed","message_id":"m1"')  # torn
        self.crash(relay)
        result = self.claim(relay)
        self.assertEqual(result["pending_completion"], ["m1"])
        self.assertEqual(relay.acked, [])
        self.assertEqual(st.journal_stats(self.state)["journal_torn_lines"], 1)

    def test_lease_lost_ack_missing_then_redelivery_acks(self):
        relay = FakeRelay([message("m1")])
        self.claim(relay)
        relay.expire_lease()  # lease lost during processing
        done = adapter.complete_message(relay, self.state, "m1")
        self.assertEqual(done["acked"], [])
        self.assertEqual(len(done["missing"]), 1)
        result = self.claim(relay)  # completed duplicate: immediate ACK
        self.assertEqual(result["new_messages"], [])
        self.assertEqual(relay.acked, ["m1"])

    def test_metrics_bounded_no_content_or_secret(self):
        relay = FakeRelay([message("m1", text="TOP-SECRET-CONTENT")])
        self.claim(relay)
        adapter.complete_message(relay, self.state, "m1")
        raw = (self.state / "metrics.jsonl").read_text()
        self.assertNotIn("TOP-SECRET-CONTENT", raw)
        for line in self.metrics():
            self.assertIn(line["result"], st.RESULTS)
            self.assertLessEqual(len(line.get("message_ids", [])), 20)

    def test_second_claim_while_busy_skips(self):
        relay = FakeRelay([message("m1"), message("m2")])
        self.claim(relay)
        result = self.claim(relay)  # busy PID = this live process
        self.assertEqual(result["skipped"], "worker_busy")
        self.assertEqual(
            [c[1] for c in relay.calls].count("/queue/claim"), 1)

    def test_empty_queue(self):
        relay = FakeRelay([])
        result = self.claim(relay)
        self.assertEqual(result["new_messages"], [])
        self.assertEqual(self.metrics()[-1]["result"], "empty")


class RenewerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = pathlib.Path(self.tmp.name)
        st.write_busy(self.state, "b1", pid=123)

    def tearDown(self):
        self.tmp.cleanup()

    def test_renews_until_done(self):
        relay = FakeRelay([message("m1")])
        relay("POST", "/queue/claim", {})
        sleeps = []

        def sleep(secs):
            sleeps.append(secs)
            if len(sleeps) >= 12:  # worker finishes during 2nd interval
                st.clear_busy(self.state, "b1")

        outcome = renewer.run_renewer(
            relay, self.state, "b1", interval_secs=10,
            sleep=sleep, now_ms=lambda: st.now_ms())
        self.assertEqual(outcome["result"], "done")
        self.assertEqual(outcome["renewals"], 1)

    def test_progress_stale_stops_renewing(self):
        relay = FakeRelay([message("m1")])
        relay("POST", "/queue/claim", {})
        outcome = renewer.run_renewer(
            relay, self.state, "b1", interval_secs=1,
            progress_ttl_secs=1, sleep=lambda s: None,
            now_ms=lambda: st.now_ms() + 10_000)
        self.assertEqual(outcome, {"result": "progress_stale", "renewals": 0})
        self.assertEqual(
            [c[1] for c in relay.calls].count("/queue/renew"), 0)

    def test_renew_failure_fail_safe(self):
        relay = FakeRelay([])  # no live batch: renew raises
        outcome = renewer.run_renewer(
            relay, self.state, "b1", interval_secs=1,
            sleep=lambda s: None)
        self.assertEqual(outcome["result"], "renew_failed")

    def test_budget_bounded(self):
        relay = FakeRelay([message("m1")])
        relay("POST", "/queue/claim", {})
        outcome = renewer.run_renewer(
            relay, self.state, "b1", interval_secs=1, max_renewals=2,
            sleep=lambda s: None)
        self.assertEqual(outcome, {"result": "budget_exhausted",
                                   "renewals": 2})


if __name__ == "__main__":
    unittest.main()
