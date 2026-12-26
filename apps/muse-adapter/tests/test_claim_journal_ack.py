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
    "trusted_senders": ["muse-hanah", "muse-b"],
    "trusted_origins": [{"agent": "muse-hanah", "chat_id": ORIGIN}],
    "routes": [], "outbound_origins": [],
}


THREAD = "00000000-0000-4000-8000-000000000011"


def route_fn(message, registry=None):
    import route as route_module

    return route_module.route(message, registry or REGISTRY)


def reply_target_fn(message, registry=None):
    import route as route_module

    return route_module.reply_target(message, registry or REGISTRY)


FOREIGN_ORIGIN = "00000000-0000-4000-8000-000000000099"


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


def assigned(mid="m1", sender="muse-hanah"):
    return message(
        mid, "do the work", sender=sender,
        threadId=THREAD, threadKind="dm",
        extensions={"kanso.routing": {
            "origin_chat_id": FOREIGN_ORIGIN, "task_id": "job-1",
            "report_kind": "result"}})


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
        self.fail_disposition = False
        self.dispositions = {}  # message_id -> body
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
        if path.startswith("/messages/") \
                and path.endswith("/disposition"):
            if self.fail_disposition:
                raise ConnectionError("disposition unreachable")
            mid = path.split("/")[2]
            prior = self.dispositions.get(mid)
            if prior and prior["disposition"] != body["disposition"]:
                raise RuntimeError("conflict")
            self.dispositions[mid] = body
            return {"messageId": mid,
                    "disposition": body["disposition"],
                    "reasonCode": body["reasonCode"],
                    "duplicate": prior is not None}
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
        return adapter.claim_batch(
            relay, self.state, route_fn=route_fn,
            reply_target_fn=reply_target_fn, registry=REGISTRY, **kw)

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

    def test_untrusted_confirmation_quarantined_not_silent(self):
        # ADR-0031: never silent/no-effect, never handed to the
        # worker; ACK only after durable quarantine disposition.
        evil = message("m1", "received", sender="muse-evil",
                       threadId=THREAD, threadKind="group",
                       extensions={"kanso.routing": {
                           "origin_chat_id": ORIGIN, "task_id": "t1",
                           "report_kind": "confirmation"}})
        relay = FakeRelay([evil])
        result = self.claim(relay)
        self.assertEqual(result["new_messages"], [])
        self.assertEqual(result["pending_completion"], [])
        self.assertEqual(result["quarantined"], ["m1"])
        self.assertEqual(relay.acked, ["m1"])
        self.assertEqual(relay.dispositions["m1"], {
            "disposition": "quarantined",
            "reasonCode": "untrusted_sender"})
        journal = [json.loads(x) for x in
                   (self.state / "journal.jsonl").read_text().splitlines()]
        self.assertNotIn("received", json.dumps(journal))
        self.assertEqual(journal[-1]["disposition"], "quarantined")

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

    def test_complete_reply_hook_owns_envelope(self):
        relay = FakeRelay([assigned()])
        claimed = self.claim(relay)["new_messages"][0]
        self.assertEqual(claimed["_reply_target"]["thread_id"], THREAD)
        self.assertEqual(claimed["_reply_target"]["thread_kind"], "dm")
        self.assertEqual(
            claimed["_reply_target"]["routing"]["origin_chat_id"],
            FOREIGN_ORIGIN)
        journal = [json.loads(x) for x in
                   (self.state / "journal.jsonl").read_text().splitlines()]
        self.assertEqual(
            journal[0]["reply_target"]["routing"]["task_id"], "job-1")
        self.assertEqual(journal[0]["trust"], "trusted")
        sent = []

        def sender(route, text, kind, key, message_id):
            sent.append((route, text, kind, key, message_id))
            self.assertEqual(relay.acked, [])  # ACK only after reply
            return {"fallback": False, "result": success_result()}

        done = adapter.complete_message(
            relay, self.state, "m1", "replied",
            reply_text="finished", report_kind="result",
            send_reply_fn=sender)
        self.assertEqual(sent[0][0]["thread_id"], THREAD)
        self.assertEqual(
            sent[0][0]["routing"]["origin_chat_id"], FOREIGN_ORIGIN)
        self.assertEqual(sent[0][1:], (
            "finished", "result", claimed["_effect_idempotency_key"],
            "m1"))
        self.assertEqual(relay.acked, ["m1"])
        self.assertFalse(done["reply_fallback"])
        raw = (self.state / "journal.jsonl").read_text()
        self.assertNotIn("finished", raw.splitlines()[-1])

    def test_routed_reply_failure_or_missing_text_never_acks(self):
        relay = FakeRelay([assigned()])
        self.claim(relay)
        with self.assertRaises(ValueError):
            adapter.complete_message(relay, self.state, "m1", "replied")
        keys = []

        def failing(route, text, kind, key, message_id):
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
        self.assertNotIn(
            '"event":"completed"',
            (self.state / "journal.jsonl").read_text())

        def succeeding(route, text, kind, key, message_id):
            keys.append(key)
            return {"fallback": True, "result": success_result()}

        done = adapter.complete_message(
            relay, self.state, "m1", "replied", reply_text="done",
            send_reply_fn=succeeding)
        self.assertEqual(keys[0], keys[1])  # replay dedupes
        self.assertTrue(done["reply_fallback"])
        self.assertEqual(relay.acked, ["m1"])

    def test_untrusted_cannot_complete_as_reply(self):
        relay = FakeRelay([assigned(sender="muse-evil")])
        result = self.claim(relay)
        self.assertEqual(result["new_messages"], [])
        self.assertEqual(result["quarantined"], ["m1"])
        # Already terminal: replay complete sends nothing.
        sent = []
        done = adapter.complete_message(
            relay, self.state, "m1", "replied", reply_text="done",
            send_reply_fn=lambda *a: sent.append(a) or {
                "fallback": False, "result": success_result()})
        self.assertTrue(done["already_completed"])
        self.assertEqual(sent, [])

    def test_replied_requires_text_and_thread_target(self):
        # No trusted route (unrouted message) and no text: the
        # P2 hole completed+ACKed without sending anything.
        relay = FakeRelay([message("m1")])
        self.claim(relay)
        for text in (None, "", "   "):
            with self.assertRaises(ValueError):
                adapter.complete_message(
                    relay, self.state, "m1", "replied",
                    reply_text=text,
                    send_reply_fn=lambda *a: {
                        "fallback": False, "result": success_result()})
        with self.assertRaises(ValueError):  # text but no thread target
            adapter.complete_message(
                relay, self.state, "m1", "replied", reply_text="done",
                send_reply_fn=lambda *a: {
                    "fallback": False, "result": success_result()})
        self.assertEqual(relay.acked, [])
        self.assertNotIn(
            '"event":"completed"',
            (self.state / "journal.jsonl").read_text())
        # Trusted route but empty/whitespace text also refuses.
        with tempfile.TemporaryDirectory() as other:
            self.state = pathlib.Path(other)
            relay2 = FakeRelay([assigned()])
            self.claim(relay2)
            for text in ("", "   "):
                with self.assertRaises(ValueError):
                    adapter.complete_message(
                        relay2, self.state, "m1", "replied",
                        reply_text=text,
                        send_reply_fn=lambda *a: {
                            "fallback": False,
                            "result": success_result()})
            self.assertEqual(relay2.acked, [])

    def test_malformed_reply_outcome_never_completes_or_acks(self):
        relay = FakeRelay([assigned()])
        self.claim(relay)
        bad_outcomes = [
            None, [], {"ok": True},
            {"fallback": False, "result": {"ok": True}},
            {"fallback": False, "result": []},
            {"fallback": "no", "result": success_result()},
            {"result": success_result()},
        ]
        for outcome in bad_outcomes:
            with self.assertRaises(RuntimeError):
                adapter.complete_message(
                    relay, self.state, "m1", "replied",
                    reply_text="done",
                    send_reply_fn=lambda *a, o=outcome: o)
            self.assertEqual(relay.acked, [])
            self.assertNotIn(
                '"event":"completed"',
                (self.state / "journal.jsonl").read_text())

    def test_reply_status_gate_controls_complete_and_ack(self):
        # Crash replay with the same effect key can return the
        # original reply as expired/dead_letter. That reply is no
        # longer live, so complete must not journal completion or
        # ACK the inbound message. Unknown/missing statuses fail
        # closed too; only queued/delivered/acked complete + ACK.
        for status in ("expired", "dead_letter", "sent", Ellipsis):
            with self.subTest(status=status), \
                    tempfile.TemporaryDirectory() as tmp:
                self.state = pathlib.Path(tmp)
                relay = FakeRelay([assigned()])
                self.claim(relay)
                with self.assertRaises(RuntimeError):
                    adapter.complete_message(
                        relay, self.state, "m1", "replied",
                        reply_text="done",
                        send_reply_fn=lambda *a, s=status: {
                            "fallback": False,
                            "result": success_result(s)})
                self.assertEqual(relay.acked, [])
                self.assertNotIn(
                    '"event":"completed"',
                    (self.state / "journal.jsonl").read_text())
        for status in ("queued", "delivered", "acked"):
            with self.subTest(status=status), \
                    tempfile.TemporaryDirectory() as tmp:
                self.state = pathlib.Path(tmp)
                relay = FakeRelay([assigned()])
                self.claim(relay)
                adapter.complete_message(
                    relay, self.state, "m1", "replied",
                    reply_text="done",
                    send_reply_fn=lambda *a, s=status: {
                        "fallback": False, "result": success_result(s)})
                self.assertEqual(relay.acked, ["m1"])
                self.assertIn(
                    '"event":"completed"',
                    (self.state / "journal.jsonl").read_text())

    def test_complete_cli_has_no_routing_envelope_args(self):
        import contextlib
        import io

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            with self.assertRaises(SystemExit):
                adapter.main(["complete", "--help"])
        help_text = out.getvalue()
        self.assertIn("--reply-text", help_text)
        self.assertIn("--report-kind", help_text)
        for forbidden in ("--origin", "--task", "--to", "--chat"):
            self.assertNotIn(forbidden, help_text)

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
