import json
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import claim_journal_ack as adapter  # noqa: E402


def message(mid, text="hello"):
    return {
        "id": mid,
        "sender": {"handle": "muse-b"},
        "parts": [{"type": "text", "text": text}],
    }


class FakeRelay:
    """Stub claim/ack; records call order and journal state at ACK."""

    def __init__(self, batches, state, fail_ack=False):
        self.batches = list(batches)
        self.state = pathlib.Path(state)
        self.fail_ack = fail_ack
        self.calls = []
        self.journal_lines_at_ack = None

    def __call__(self, method, path, body=None):
        self.calls.append((method, path, body))
        if path == "/queue/claim":
            return self.batches.pop(0)
        if path == "/queue/ack":
            journal = self.state / "journal.jsonl"
            self.journal_lines_at_ack = (
                len(journal.read_text().splitlines()) if journal.exists() else 0
            )
            if self.fail_ack:
                raise ConnectionError("ack unreachable")
            return {"acked": body["entryIds"], "missing": []}
        raise AssertionError(path)


def batch(batch_id, messages):
    return {
        "batchId": batch_id,
        "entries": [
            {"id": f"e-{m['id']}", "messageId": m["id"]} for m in messages
        ],
        "messages": messages,
    }


class ClaimJournalAckTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = pathlib.Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def test_claim_journal_ack_with_route_and_metrics(self):
        relay = FakeRelay([batch("b1", [message("m1"), message("m2")])],
                          self.state)
        result = adapter.claim_journal_ack(relay, self.state)
        self.assertEqual(result["batch_id"], "b1")
        self.assertEqual(result["acked"], ["e-m1", "e-m2"])
        self.assertEqual(result["duplicates"], 0)
        self.assertEqual(len(result["new_messages"]), 2)
        self.assertIn("_route", result["new_messages"][0])
        # Journal was durable before ACK was sent.
        self.assertEqual(relay.journal_lines_at_ack, 2)
        metrics = [
            json.loads(line)
            for line in (self.state / "metrics.jsonl").read_text().splitlines()
        ]
        self.assertEqual(metrics[-1]["new"], 2)
        self.assertEqual(metrics[-1]["acked"], 2)
        self.assertTrue((self.state / "busy.json").exists())

    def test_redelivery_is_deduplicated_not_reprocessed(self):
        first = FakeRelay([batch("b1", [message("m1")])], self.state)
        adapter.claim_journal_ack(first, self.state)
        second = FakeRelay(
            [batch("b2", [message("m1"), message("m2")])], self.state
        )
        result = adapter.claim_journal_ack(second, self.state)
        self.assertEqual(result["duplicates"], 1)
        self.assertEqual(
            [m["id"] for m in result["new_messages"]], ["m2"]
        )
        # The duplicate entry is still ACKed so it leaves the queue.
        self.assertEqual(result["acked"], ["e-m1", "e-m2"])
        journal = (self.state / "journal.jsonl").read_text().splitlines()
        self.assertEqual(len(journal), 2)

    def test_empty_queue_acks_nothing(self):
        relay = FakeRelay(
            [{"batchId": None, "entries": [], "messages": []}], self.state
        )
        result = adapter.claim_journal_ack(relay, self.state)
        self.assertEqual(result["new_messages"], [])
        self.assertEqual([c[1] for c in relay.calls], ["/queue/claim"])

    def test_ack_failure_raises_after_journaling(self):
        relay = FakeRelay(
            [batch("b1", [message("m1")])], self.state, fail_ack=True
        )
        with self.assertRaises(ConnectionError):
            adapter.claim_journal_ack(relay, self.state)
        # Journaled before the failure: redelivery will dedupe.
        self.assertEqual(
            len((self.state / "journal.jsonl").read_text().splitlines()), 1
        )
        metrics = [
            json.loads(line)
            for line in (self.state / "metrics.jsonl").read_text().splitlines()
        ]
        self.assertEqual(metrics[-1]["error"], "ConnectionError")


if __name__ == "__main__":
    unittest.main()
