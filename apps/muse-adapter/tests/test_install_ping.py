import json
import os
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import install  # noqa: E402
import ping_plan  # noqa: E402

MAIN = "00000000-0000-4000-8000-000000000001"
ADAPTER = pathlib.Path(__file__).resolve().parents[1]


class InstallTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = pathlib.Path(self.tmp.name)
        self.token = self.home / "token-muse-peter"
        self.token.write_text("secret-token\n")
        os.chmod(self.token, 0o600)

    def tearDown(self):
        self.tmp.cleanup()

    def plan(self, agent="muse-peter", token=None):
        return install.build_plan(
            self.home, agent, ADAPTER, token or self.token,
            "https://relay.example.com", MAIN)

    def test_dry_run_writes_nothing(self):
        rc = install.main([
            "--agent", "muse-peter", "--token-file", str(self.token),
            "--main-chat-id", MAIN, "--home", str(self.home),
            "--adapter-dir", str(ADAPTER), "--dry-run"])
        self.assertEqual(rc, 0)
        self.assertFalse((self.home / ".config").exists())
        self.assertFalse((self.home / "hooks").exists())

    def test_token_mode_must_be_600(self):
        os.chmod(self.token, 0o644)
        _, _, problem = self.plan()
        self.assertEqual(problem, "token_file_mode_not_600")

    def test_apply_disabled_then_rollback_verified(self):
        paths, files, problem = self.plan()
        self.assertIsNone(problem)
        # Pre-existing definition must be restored by rollback.
        paths["definition"].parent.mkdir(parents=True)
        paths["definition"].write_text('{"enabled":true,"old":1}\n')
        journal = paths["state_dir"] / "journal.jsonl"
        paths["state_dir"].mkdir(parents=True)
        journal.write_text('{"event":"claimed"}\n')
        install.apply_plan(paths, files)
        definition = json.loads(paths["definition"].read_text())
        self.assertFalse(definition["enabled"])
        self.assertEqual(oct(paths["env_file"].stat().st_mode & 0o777),
                         "0o600")
        self.assertEqual(oct(paths["state_dir"].stat().st_mode & 0o777),
                         "0o700")
        report = install.rollback(paths)
        self.assertTrue(report["verified"])
        self.assertTrue(report["journal_preserved"])
        self.assertEqual(paths["definition"].read_text(),
                         '{"enabled":true,"old":1}\n')
        self.assertFalse(paths["env_file"].exists())
        self.assertTrue(journal.exists())  # dedupe record kept

    def test_hook_prompt_and_mcp_client_config(self):
        paths, files, problem = install.build_plan(
            self.home, "muse-peter", ADAPTER, self.token,
            "https://relay.example.com", MAIN,
            mcp_client=self.home / "mcp_client.py")
        self.assertIsNone(problem)
        by_path = {str(path): text for path, text, _ in files}
        self.assertIn("KANSO_RELAY_MCP_CLIENT=",
                      by_path[str(paths["env_file"])])
        prompt = json.loads(by_path[str(paths["definition"])])["prompt"]
        self.assertIn("chat.send_message", prompt)
        self.assertIn("--reply-text", prompt)
        self.assertIn("Do not call send_routed.py for replies", prompt)
        self.assertNotIn("--origin-chat-id", prompt)

    def test_default_mcp_client_is_absolute_template_path(self):
        paths, files, problem = self.plan()
        self.assertIsNone(problem)
        by_path = {str(path): text for path, text, _ in files}
        self.assertIn(
            f"KANSO_RELAY_MCP_CLIENT={ADAPTER / 'mcp_client.py'}",
            by_path[str(paths["env_file"])])

    def test_shared_token_refused(self):
        paths, files, _ = self.plan()
        install.apply_plan(paths, files)
        _, _, problem = self.plan(agent="muse-ethan")
        self.assertEqual(problem, "token_file_shared_with_other_agent")

    def test_verify_enabled_requires_scheduler_and_log(self):
        paths, files, problem = self.plan()
        self.assertIsNone(problem)
        install.apply_plan(paths, files)
        now = 1_800_000_000_000
        # Hand-edited enabled:true with no scheduler registration
        # (the 2026-12-24 Ethan case) must NOT verify.
        definition = json.loads(paths["definition"].read_text())
        definition.update({"enabled": True, "updated_at_ms": now - 1000,
                           "poll_interval_secs": 15})
        paths["definition"].write_text(json.dumps(definition))
        report = install.verify_enabled(paths, now_ms=lambda: now)
        self.assertFalse(report["verified"])
        self.assertIn("poll_schedule_not_registered",
                      report["problems"])
        self.assertIn("hook_log_missing", report["problems"])
        self.assertIn("hooks.enable", report["required_action"])
        # Registered schedule for a stale definition also fails.
        paths["poll_schedule"].parent.mkdir(parents=True)
        paths["poll_schedule"].write_text(json.dumps({
            "scheduled_at_ms": now,
            "definition_updated_at_ms": now - 999_000}))
        paths["hook_log"].parent.mkdir(parents=True)
        paths["hook_log"].write_text(json.dumps(
            {"started_at_ms": now - 500}) + "\n")
        report = install.verify_enabled(paths, now_ms=lambda: now)
        self.assertFalse(report["verified"])
        self.assertIn("poll_schedule_stale_definition",
                      report["problems"])
        # Matching schedule + fresh log after enable passes.
        paths["poll_schedule"].write_text(json.dumps({
            "scheduled_at_ms": now,
            "definition_updated_at_ms": now - 1000}))
        report = install.verify_enabled(paths, now_ms=lambda: now)
        self.assertTrue(report["verified"], report)
        self.assertTrue(report["poll_schedule_registered"])
        # A log line from before the enable does not pass.
        paths["hook_log"].write_text(json.dumps(
            {"started_at_ms": now - 5000}) + "\n")
        report = install.verify_enabled(paths, now_ms=lambda: now)
        self.assertFalse(report["verified"])
        self.assertIn("hook_log_before_enable", report["problems"])

    def test_verify_token_handle_only(self):
        class Resp:
            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

            def read(self):
                return json.dumps(
                    {"handle": "muse-peter", "scope": "messaging"}
                ).encode()

        seen = {}

        def opener(request, timeout=None):
            seen["url"] = request.full_url
            return Resp()

        check = install.verify_token(
            "https://relay.example.com", self.token, "muse-peter",
            opener=opener)
        self.assertTrue(check["handle_matches"])
        self.assertTrue(seen["url"].endswith("/me"))


class PingPlanTest(unittest.TestCase):
    def test_plan_bounded_and_inert(self):
        plan = ping_plan.build_plan("r1")
        self.assertTrue(plan["sends_nothing"])
        self.assertTrue(plan["enables_nothing"])
        self.assertEqual(plan["agents"],
                         ["muse-peter", "muse-ethan", "muse-tony"])
        self.assertEqual(plan["bounds"]["deadletter_delta_allowed"], 0)
        self.assertEqual(plan["bounds"]["queue_residue_allowed"], 0)
        pings = [s for s in plan["steps"] if s["step"] == "send_one_ping"]
        self.assertEqual(len(pings), 3)
        self.assertTrue(all(p["report_kind"] == "confirmation"
                            for p in pings))

    def test_refuses_without_dry_run(self):
        with self.assertRaises(SystemExit):
            ping_plan.main([])


if __name__ == "__main__":
    unittest.main()
