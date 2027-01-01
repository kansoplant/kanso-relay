# ADR-0050 — Owned-child provider connection speaks app-server stdio

Status: proposed for Codex review (PR #133 finding 2, local-node
runtime plan v0.5). No merge, deploy, provisioning, dry-run,
real message or cutover in this slice; the legacy route stays
main.

## Context

ADR-0047 pinned the AgentWorkforce `agent-relay-node` crate
inside the Rust native helper. That crate's `frame` /
`upgrade_request` / `Decoder` framing is the WebSocket proxy
path the helper uses to join an **existing** Codex session:
the helper describe reports `sessionMode: "existing-proxy"`,
`loadedOnly: true`, and the helper transport is one-shot —
one request per invocation, no retained connection. It cannot
spawn or own a child, cannot start a thread on a child the
daemon spawned, and cannot surface that child's approval
requests on a connection the daemon holds.

Plan v0.5 inverts ownership: the daemon spawns the provider
child itself (`codex app-server`) suspended in a Job Object
and holds its single provider connection as anchor, delivery
channel and approval channel (ADR-0049). The question finding
2 raised is whether that retained connection must reuse the
pinned AgentWorkforce framing instead of speaking JSON-RPC
directly.

## Decision

The owned child's native transport is its own stdio:
newline-delimited JSON-RPC 2.0, which is the Codex app-server
protocol itself, not a KANSO-invented framing. The daemon
therefore speaks it directly on the child's private pipes in
`owned-runtime/provider-connection.mjs`:

- Handshake is enforced: `initialize`, provider version-pin
  check against the observed `userAgent`, then the
  `initialized` notification — before any other request.
- `thread/start` applies the full configured policy in
  app-server schema (`approvalPolicy`, `sandbox`, and config
  overrides for `sandbox_workspace_write.network_access`,
  per-server `mcp_servers.<name>.enabled`, `features.hooks`).
  MCP overrides are built from the `config/read` inventory so
  every configured server outside the allowlist is disabled;
  an allowlisted but unconfigured server is a blocker.
- Only provider-reported effective facts are recorded:
  `thread/start` effective model/cwd/approval/sandbox,
  `mcpServerStatus/list` enabled set for the exact thread,
  `hooks/list` trust and effective `config/read`. Missing or
  mismatching facts fail the launch closed with a coded
  blocker; configured values are never relabelled observed.

The pinned AgentWorkforce framing is **not** rewritten in JS
and the existing-session helper transport is **not**
substituted for the retained connection: both belong to the
existing-session path, which stays exactly as ADR-0047 froze
it (helper observation ops still run through the qualified
helper, off the supervisor event loop). Reusing the proxy
framing for the owned child would mean routing the daemon's
own child through a WebSocket proxy built to join someone
else's session — a second connection owner beside the
supervisor, against ADR-0049.

## Consequences

- Two transports coexist by ownership, not duplication:
  existing session -> Rust helper (pinned crate, proxy
  framing); owned child -> daemon-held stdio JSON-RPC.
- The daemon owns app-server protocol compatibility: the
  provider version pin is enforced at initialize, and any
  app-server schema drift surfaces as a coded effective-facts
  blocker at launch, never as a silently weakened policy.
- Qualification still owes a real Windows transcript against
  the pinned provider build proving `config/read`,
  `mcpServerStatus/list` and `hooks/list` report the shapes
  validated here; until then the owned path stays
  fail-closed and unclaimable in production.
