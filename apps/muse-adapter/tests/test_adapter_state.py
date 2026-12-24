import json
import pathlib
import sys
import tempfile
import unittest
import uuid

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import adapter_state as st  # noqa: E402
import config  # noqa: E402
from unittest import mock  # noqa: E402

DAY = 24 * 60 * 60 * 1000
NOW = 1_800_000_000_000


def claimed(mid, ts, text="secret content"):
    return {"event": "claimed", "ts_ms": ts, "message_id": mid,
            "batch_id": "b1", "entry_id": f"e-{mid}",
            "route": {"action": "deliver"},
            "message": {"id": mid,
                        "parts": [{"type": "text", "text": text}]}}


def completed(mid, ts):
    return {"event": "completed", "ts_ms": ts, "message_id": mid,
            "batch_id": "b1", "entry_id": f"e-{mid}",
            "result": "effect"}


class EffectKeyTest(unittest.TestCase):
    def test_deterministic_uuid(self):
        key = st.effect_key("m1")
        self.assertEqual(uuid.UUID(key).version, 5)
        self.assertEqual(key, st.effect_key("m1"))
        self.assertNotEqual(key, st.effect_key("m2"))


class CompactJournalTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = pathlib.Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, events, torn=False):
        journal = self.state / "journal.jsonl"
        journal.write_text(
            "".join(json.dumps(e) + "\n" for e in events)
            + ('{"event":"completed","message_id":"x"' if torn else ""))
        return journal

    def test_completed_become_content_free_tombstones(self):
        journal = self.write([
            claimed("done", NOW - DAY), completed("done", NOW - DAY),
            claimed("open", NOW - DAY),
        ], torn=True)
        result = st.compact_journal(self.state, now=NOW)
        raw = journal.read_text()
        self.assertEqual(result["tombstones_kept"], 1)
        self.assertEqual(result["incomplete_kept"], 1)
        self.assertEqual(result["torn_dropped"], 1)
        # Incomplete keeps full content for resume; completed does not.
        self.assertEqual(raw.count("secret content"), 1)
        folded = st.read_journal(self.state)
        self.assertTrue(folded["done"]["completed"])
        self.assertNotIn("message", folded["done"])
        self.assertEqual(folded["open"]["message"]["id"], "open")
        self.assertFalse(folded["open"]["completed"])

    def test_retention_age_and_count_bound_dedupe_window(self):
        events = []
        for i in range(5):
            events += [claimed(f"m{i}", NOW - i * DAY),
                       completed(f"m{i}", NOW - i * DAY)]
        events += [claimed("old", NOW - 40 * DAY),
                   completed("old", NOW - 40 * DAY)]
        self.write(events)
        result = st.compact_journal(
            self.state, now=NOW, retention_ms=30 * DAY,
            max_completed=3)
        self.assertEqual(result["tombstones_kept"], 3)
        self.assertEqual(result["completed_dropped"], 3)
        folded = st.read_journal(self.state)
        self.assertEqual(
            sorted(m for m, s in folded.items() if s["completed"]),
            ["m0", "m1", "m2"])

    def test_maybe_compact_thresholds(self):
        self.write([claimed("m1", NOW)])
        self.assertIsNone(st.maybe_compact_journal(self.state, now=NOW))
        result = st.maybe_compact_journal(
            self.state, now=NOW, compact_lines=0)
        self.assertTrue(result["compacted"])

    def test_compact_missing_journal_is_noop(self):
        result = st.compact_journal(self.state, now=NOW)
        self.assertFalse(result["compacted"])


class RetentionConfigTest(unittest.TestCase):
    def test_defaults_and_bounds(self):
        with mock.patch.dict("os.environ", {}, clear=True), \
                mock.patch.object(config, "load_env_file", return_value={}):
            self.assertEqual(config.journal_retention_ms(), 30 * DAY)
            self.assertEqual(config.journal_max_completed(), 1000)
            self.assertEqual(config.journal_compact_lines(), 2000)
            self.assertEqual(config.journal_compact_bytes(), 8388608)
        env = {"KANSO_JOURNAL_RETENTION_DAYS": "9999",
               "KANSO_JOURNAL_MAX_COMPLETED": "-1",
               "KANSO_JOURNAL_COMPACT_LINES": "bad",
               "KANSO_JOURNAL_COMPACT_BYTES": "1"}
        with mock.patch.dict("os.environ", env, clear=True):
            self.assertEqual(config.journal_retention_ms(), 365 * DAY)
            self.assertEqual(config.journal_max_completed(), 0)
            self.assertEqual(config.journal_compact_lines(), 2000)
            self.assertEqual(config.journal_compact_bytes(), 1024)


if __name__ == "__main__":
    unittest.main()
