#!/usr/bin/env python3
"""Standard KANSO Relay MCP client for the Muse adapter template.

Interface used by send_routed.py / reply_flow.py:

  mcp_client.py --token-file <file> call-tool \
      --name send_message --args '<json object>'

The endpoint is ``<KANSO_RELAY_URL>/mcp`` (config.py: process env
wins over the per-agent env file); ``--url`` overrides the base URL
for one invocation. Arguments are forwarded verbatim, so a
canonical ``send_message`` payload keeps ``schemaVersion``,
``parts`` and ``extensions`` (including ``kanso.routing``)
unchanged. The MCP result object is printed as one JSON line on
stdout; ``isError`` results and transport failures exit 1.

Security boundary: the Bearer token is read only from
``--token-file``, which must be a regular, owned, mode-600 file
(not a symlink). The token never appears in argv, stdout, stderr
or logs. Authenticated requests never follow redirects. Every
failure is fail-closed with a bounded error code and no replay:
after an ambiguous write failure the caller must check state /
reuse the same idempotency key instead of resending blindly.
"""
import argparse
import json
import os
import pathlib
import stat
import sys
import urllib.error
import urllib.parse
import urllib.request
import uuid

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import config  # noqa: E402

ALLOWED_TOOLS = {
    "whoami", "send_message", "inbox", "ack",
    "get_thread", "list_peers", "list_threads",
}
PROTOCOLS = {"2025-11-25", "2025-06-18", "2025-03-26",
             "2024-11-05", "2024-10-07"}
# Non-Python-default UA: the trial host sits behind Cloudflare,
# whose Browser Integrity Check blocks Python-urllib (error 1010).
USER_AGENT = "curl/8.5.0"
TIMEOUT_SECS = 45


class McpClientError(RuntimeError):
    """Bounded failure code; never carries token or content."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise McpClientError("mcp_redirect_refused")


def read_token(token_file):
    """Read the token from a regular owned mode-600 file only."""
    path = pathlib.Path(token_file).expanduser()
    try:
        info = path.lstat()
    except OSError:
        raise McpClientError("token_file_missing") from None
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        raise McpClientError("token_file_not_regular")
    if info.st_mode & 0o077:
        raise McpClientError("token_file_mode_not_600")
    if info.st_uid != os.getuid():
        raise McpClientError("token_file_not_owned")
    try:
        token = path.read_text(encoding="utf-8").strip()
    except OSError:
        raise McpClientError("token_file_unreadable") from None
    if not token or any(ch.isspace() for ch in token):
        raise McpClientError("token_file_invalid")
    return token


def endpoint_for(base_url):
    """Validate the Relay base URL; return the MCP endpoint."""
    base = (base_url or "").rstrip("/")
    parsed = urllib.parse.urlsplit(base)
    if (
        parsed.scheme not in ("https", "http")
        or not parsed.hostname
        or parsed.username or parsed.password
        or parsed.query or parsed.fragment
    ):
        raise McpClientError("relay_url_invalid")
    if parsed.scheme == "http" and parsed.hostname not in (
        "localhost", "127.0.0.1", "::1"
    ):
        raise McpClientError("relay_url_not_https")
    return base + "/mcp"


def validate_call(name, arguments):
    """Fail closed locally on a malformed tool call."""
    if name not in ALLOWED_TOOLS:
        raise McpClientError("tool_not_allowed")
    if not isinstance(arguments, dict):
        raise McpClientError("args_not_object")
    if name == "send_message":
        if not isinstance(arguments.get("to"), str) \
                or not arguments["to"]:
            raise McpClientError("send_message_to_invalid")
        try:
            uuid.UUID(str(arguments.get("idempotencyKey")))
        except (ValueError, AttributeError, TypeError):
            raise McpClientError(
                "send_message_idempotency_key_not_uuid") from None
        canonical = "schemaVersion" in arguments or "parts" in arguments
        if canonical and "text" in arguments:
            raise McpClientError("send_message_mixed_legacy_canonical")
        if "extensions" in arguments and not isinstance(
                arguments["extensions"], dict):
            raise McpClientError("send_message_extensions_not_object")


class McpClient:
    """One initialize handshake, then one tools/list|call request."""

    def __init__(self, token, endpoint, opener=None):
        self._token = token
        self.endpoint = endpoint
        self.opener = opener or urllib.request.build_opener(
            _NoRedirect())
        self.session = None
        self.protocol = "2025-11-25"
        self.sequence = 0

    def _send(self, method, params, notification=False):
        self.sequence += 1
        request_id = None if notification else self.sequence
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if request_id is not None:
            body["id"] = request_id
        headers = {
            "Authorization": "Bearer " + self._token,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "MCP-Protocol-Version": self.protocol,
            "User-Agent": USER_AGENT,
        }
        if self.session:
            headers["Mcp-Session-Id"] = self.session
        request = urllib.request.Request(
            self.endpoint, data=json.dumps(body).encode(),
            headers=headers, method="POST")
        try:
            with self.opener.open(
                    request, timeout=TIMEOUT_SECS) as response:
                session = response.headers.get("Mcp-Session-Id")
                if session:
                    if not all(33 <= ord(ch) <= 126 for ch in session):
                        raise McpClientError("mcp_session_invalid")
                    self.session = session
                if notification:
                    if response.status != 202:
                        raise McpClientError(
                            "mcp_initialized_not_accepted")
                    return None
                return self._read_result(response, request_id)
        except McpClientError:
            raise
        except urllib.error.HTTPError as error:
            raise McpClientError(
                f"mcp_http_{error.code}") from None
        except (urllib.error.URLError, TimeoutError, OSError):
            raise McpClientError("mcp_request_failed") from None

    @staticmethod
    def _decode(payload, request_id):
        try:
            message = json.loads(payload)
        except ValueError:
            raise McpClientError("mcp_response_invalid") from None
        if not isinstance(message, dict) \
                or message.get("jsonrpc") != "2.0":
            raise McpClientError("mcp_response_invalid")
        if message.get("id") != request_id:
            return None
        if "error" in message:
            raise McpClientError("mcp_jsonrpc_error")
        if not isinstance(message.get("result"), dict):
            raise McpClientError("mcp_result_missing")
        return message["result"]

    @classmethod
    def _read_result(cls, response, request_id):
        content_type = response.headers.get_content_type()
        if content_type == "application/json":
            result = cls._decode(response.read(), request_id)
            if result is None:
                raise McpClientError("mcp_response_id_mismatch")
            return result
        if content_type != "text/event-stream":
            raise McpClientError("mcp_content_type_unsupported")
        data = []
        while True:
            line = response.readline()
            if not line:
                raise McpClientError("mcp_stream_ended")
            line = line.rstrip(b"\r\n")
            if line.startswith(b"data:"):
                data.append(line[5:].lstrip(b" "))
            elif not line and data:
                result = cls._decode(b"\n".join(data), request_id)
                data.clear()
                if result is not None:
                    return result

    def initialize(self):
        result = self._send("initialize", {
            "protocolVersion": self.protocol,
            "capabilities": {},
            "clientInfo": {"name": "kanso-muse-adapter", "version": "2"},
        })
        protocol = result.get("protocolVersion")
        capabilities = result.get("capabilities")
        if protocol not in PROTOCOLS \
                or not isinstance(capabilities, dict) \
                or not isinstance(capabilities.get("tools"), dict):
            raise McpClientError("mcp_protocol_unsupported")
        self.protocol = protocol
        self._send("notifications/initialized", {}, notification=True)

    def list_tools(self, cursor=None):
        return self._send(
            "tools/list", {"cursor": cursor} if cursor else {})

    def call_tool(self, name, arguments):
        validate_call(name, arguments)
        return self._send("tools/call", {
            "name": name, "arguments": arguments})


def main(argv=None, opener=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--token-file", required=True,
                        help="regular owned mode-600 token file")
    parser.add_argument("--url", default=None,
                        help="Relay base URL (default KANSO_RELAY_URL)")
    subparsers = parser.add_subparsers(dest="command", required=True)
    subparsers.add_parser("list-tools").add_argument("--cursor")
    calling = subparsers.add_parser("call-tool")
    calling.add_argument("--name", required=True)
    calling.add_argument("--args", required=True,
                         help="inline JSON object")
    args = parser.parse_args(argv)
    try:
        arguments = None
        if args.command == "call-tool":
            try:
                arguments = json.loads(args.args)
            except ValueError:
                raise McpClientError("args_not_json") from None
            validate_call(args.name, arguments)
        token = read_token(args.token_file)
        endpoint = endpoint_for(args.url or config.relay_url())
        client = McpClient(token, endpoint, opener=opener)
        client.initialize()
        result = (
            client.list_tools(args.cursor)
            if args.command == "list-tools"
            else client.call_tool(args.name, arguments)
        )
    except McpClientError as error:
        print(json.dumps({"isError": True, "error": error.code}))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 1 if result.get("isError") else 0


if __name__ == "__main__":
    sys.exit(main())
