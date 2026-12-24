import contextlib
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import config  # noqa: E402
import mcp_client  # noqa: E402
import send_routed  # noqa: E402

ADAPTER = pathlib.Path(__file__).resolve().parents[1]
TOKEN = "test-token-never-printed"
ORIGIN = "00000000-0000-4000-8000-000000000002"
KEY = "12345678-1234-5678-1234-567812345678"


class FakeResponse:
    def __init__(self, payload=None, status=200):
        self.status = status
        self.headers = _Headers()
        self._body = json.dumps(payload).encode() if payload else b""

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self):
        return self._body


class _Headers(dict):
    def get_content_type(self):
        return "application/json"


class FakeOpener:
    """Records requests; answers initialize/initialized/tools-call."""

    def __init__(self, tool_result=None):
        self.requests = []
        self.tool_result = tool_result or {
            "content": [{"type": "text", "text": "{}"}],
            "isError": False,
        }

    def open(self, request, timeout=None):
        body = json.loads(request.data)
        self.requests.append((request, body))
        if body["method"] == "initialize":
            return FakeResponse({
                "jsonrpc": "2.0", "id": body["id"],
                "result": {
                    "protocolVersion": "2025-11-25",
                    "capabilities": {"tools": {}},
                },
            })
        if body["method"] == "notifications/initialized":
            return FakeResponse(status=202)
        return FakeResponse({
            "jsonrpc": "2.0", "id": body["id"],
            "result": self.tool_result,
        })


class McpClientTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.token_file = pathlib.Path(self.tmp.name) / "token"
        self.token_file.write_text(TOKEN + "\n")
        os.chmod(self.token_file, 0o600)

    def tearDown(self):
        self.tmp.cleanup()

    def payload(self):
        return send_routed.build_payload(
            "muse-hanah", ORIGIN, "job-1", "result", "done",
            idempotency_key=KEY)

    def test_cli_canonical_extensions_forwarded_verbatim(self):
        opener = FakeOpener()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = mcp_client.main([
                "--token-file", str(self.token_file),
                "--url", "https://relay.example.com",
                "call-tool", "--name", "send_message",
                "--args", json.dumps(self.payload()),
            ], opener=opener)
        self.assertEqual(rc, 0)
        methods = [body["method"] for _, body in opener.requests]
        self.assertEqual(methods, [
            "initialize", "notifications/initialized", "tools/call"])
        request, body = opener.requests[-1]
        self.assertEqual(request.full_url,
                         "https://relay.example.com/mcp")
        self.assertEqual(body["params"]["name"], "send_message")
        self.assertEqual(body["params"]["arguments"], self.payload())
        self.assertEqual(
            body["params"]["arguments"]["extensions"],
            {"kanso.routing": {
                "origin_chat_id": ORIGIN, "task_id": "job-1",
                "report_kind": "result"}})
        self.assertNotIn(TOKEN, out.getvalue())

    def test_token_only_in_auth_header_never_output(self):
        opener = FakeOpener()
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), \
                contextlib.redirect_stderr(err):
            rc = mcp_client.main([
                "--token-file", str(self.token_file),
                "--url", "https://relay.example.com",
                "call-tool", "--name", "whoami", "--args", "{}",
            ], opener=opener)
        self.assertEqual(rc, 0)
        self.assertNotIn(TOKEN, out.getvalue() + err.getvalue())
        for request, _ in opener.requests:
            self.assertEqual(request.headers["Authorization"],
                             "Bearer " + TOKEN)
            self.assertNotIn(TOKEN, request.full_url)
            self.assertNotIn(TOKEN, request.data.decode())

    def test_missing_and_insecure_token_fail_closed(self):
        for token_file, code in [
            (pathlib.Path(self.tmp.name) / "absent",
             "token_file_missing"),
        ]:
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = mcp_client.main([
                    "--token-file", str(token_file),
                    "--url", "https://relay.example.com",
                    "call-tool", "--name", "whoami", "--args", "{}",
                ], opener=FakeOpener())
            self.assertEqual(rc, 1)
            self.assertEqual(json.loads(out.getvalue()),
                             {"isError": True, "error": code})
        os.chmod(self.token_file, 0o644)
        with self.assertRaises(mcp_client.McpClientError) as ctx:
            mcp_client.read_token(self.token_file)
        self.assertEqual(ctx.exception.code, "token_file_mode_not_600")
        link = pathlib.Path(self.tmp.name) / "link"
        link.symlink_to(self.token_file)
        with self.assertRaises(mcp_client.McpClientError) as ctx:
            mcp_client.read_token(link)
        self.assertEqual(ctx.exception.code, "token_file_not_regular")

    def test_bad_args_and_tool_fail_closed_no_network(self):
        cases = [
            (["--name", "explode", "--args", "{}"],
             "tool_not_allowed"),
            (["--name", "send_message", "--args", "not-json"],
             "args_not_json"),
            (["--name", "send_message", "--args", "[1]"],
             "args_not_object"),
            (["--name", "send_message", "--args",
              json.dumps({"to": "muse-hanah"})],
             "send_message_idempotency_key_not_uuid"),
            (["--name", "send_message", "--args", json.dumps({
                "to": "muse-hanah", "idempotencyKey": KEY,
                "text": "x", "schemaVersion": 1, "parts": []})],
             "send_message_mixed_legacy_canonical"),
        ]
        for call_args, code in cases:
            opener = FakeOpener()
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                rc = mcp_client.main([
                    "--token-file", str(self.token_file),
                    "--url", "https://relay.example.com",
                    "call-tool", *call_args,
                ], opener=opener)
            self.assertEqual(rc, 1, code)
            self.assertEqual(json.loads(out.getvalue())["error"], code)
            self.assertEqual(opener.requests, [], code)
            self.assertNotIn(TOKEN, out.getvalue())

    def test_is_error_result_exits_1_and_is_preserved(self):
        opener = FakeOpener(tool_result={
            "content": [{"type": "text",
                         "text": "unknown_extension_key"}],
            "isError": True})
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = mcp_client.main([
                "--token-file", str(self.token_file),
                "--url", "https://relay.example.com",
                "call-tool", "--name", "send_message",
                "--args", json.dumps(self.payload()),
            ], opener=opener)
        self.assertEqual(rc, 1)
        self.assertTrue(json.loads(out.getvalue())["isError"])
        self.assertIn("unknown_extension_key", out.getvalue())

    def test_endpoint_rules(self):
        self.assertEqual(
            mcp_client.endpoint_for("https://relay.example.com/"),
            "https://relay.example.com/mcp")
        self.assertEqual(
            mcp_client.endpoint_for("http://localhost:3000"),
            "http://localhost:3000/mcp")
        for bad in ["http://relay.example.com", "ftp://x", "",
                    "https://user:pw@relay.example.com"]:
            with self.assertRaises(mcp_client.McpClientError):
                mcp_client.endpoint_for(bad)

    def test_config_default_is_template_client_absolute(self):
        old = os.environ.pop("KANSO_RELAY_MCP_CLIENT", None)
        old_env = os.environ.get("KANSO_ADAPTER_ENV_FILE")
        os.environ["KANSO_ADAPTER_ENV_FILE"] = str(
            pathlib.Path(self.tmp.name) / "absent.env")
        try:
            self.assertEqual(config.mcp_client(),
                             ADAPTER / "mcp_client.py")
            self.assertTrue(config.mcp_client().is_absolute())
        finally:
            if old is not None:
                os.environ["KANSO_RELAY_MCP_CLIENT"] = old
            if old_env is None:
                os.environ.pop("KANSO_ADAPTER_ENV_FILE", None)
            else:
                os.environ["KANSO_ADAPTER_ENV_FILE"] = old_env

    def test_send_routed_make_call_invokes_template_client(self):
        # Real subprocess against the shipped client: a missing
        # token file fails closed before any network call, and
        # send_routed surfaces the bounded error (no fallback).
        call = send_routed.make_call(
            ADAPTER / "mcp_client.py",
            pathlib.Path(self.tmp.name) / "absent")
        outcome = send_routed.send(
            call, "muse-hanah", ORIGIN, "job-1", "result", "done",
            idempotency_key=KEY)
        self.assertFalse(outcome["fallback"])
        self.assertEqual(outcome["result"],
                         {"isError": True,
                          "error": "token_file_missing"})

    def test_cli_requires_token_file(self):
        run = subprocess.run(
            [sys.executable, str(ADAPTER / "mcp_client.py"),
             "call-tool", "--name", "whoami", "--args", "{}"],
            capture_output=True, text=True)
        self.assertNotEqual(run.returncode, 0)
        self.assertNotIn(TOKEN, run.stdout + run.stderr)


if __name__ == "__main__":
    unittest.main()
