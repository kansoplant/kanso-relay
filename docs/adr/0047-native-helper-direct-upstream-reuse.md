# ADR-0047 — Native helper directly links pinned agent-relay-node

Status: proposed for Codex review (PR #131 findings 7 + 11 rework;
Owner direction 2027-01-01: reuse the proven AgentWorkforce local
delivery path as much as licence/architecture allow, KANSO keeps
server/queue/identity/audit and writes only the thin adapter).
Supersedes ADR-0045. No merge, deploy, qualification, provisioning
or live session in this slice.

## Context

ADR-0045 reimplemented the allowlisted seam behaviour in a
zero-dependency Rust helper because the pinned crate was believed
to pull Relaycast — read as a second message server/queue — into
its build graph even with `default-features=false`. PR #131 review
(finding 7) rejected that inference, and verification at the pin
`6c500d5f3b5f1407c476ad84a647087d1840c73a` settled it:

- The crate is `agent-relay-node` at `crates/relay-node`,
  Apache-2.0, library `agent_relay_node`, `publish=false`.
  A direct git dependency is feasible; vendoring is not needed.
- `default-features=false` excludes the upstream binaries
  (default features `production-binaries` + `relay-cli`; the bins
  require `production-binaries`).
- The Relaycast dependency at rev
  `a7433eb24ab42d1106bf6a52edb956051a370cc5` is the
  `packages/sdk-rust` client SDK: Apache-2.0, library-only. It is
  not a server and not a queue. KANSO never names its types and
  never instantiates a client.
- The allowlisted public symbols cover the whole seam:
  `relay::codex::runner::{ProxyStream, CodexRunner,
  SystemRunner::proxy_in_account}`,
  `relay::codex::app_server::{loaded_threads, try_loaded_threads,
  send_if_loaded, Hide::Never, TurnError}`,
  `relay::codex::app_server::{frame, upgrade_request, Decoder}`,
  `relay::codex::rollout::{RolloutSummary::load,
  RolloutSummary::turn_for}`,
  `relay::codex::processes::{process_sessions, thread_is_live,
  running_app_server_in, app_server_login_problem}`,
  `relay::process::{ProcessTable::{is_trusted_codex,
  command_line, executable, process}, SystemProcesses}` and `relay::peer::current_uid` (all under
  `agent_relay_node::`).

Finding 11 in the same review: helper qualification was a config
self-assertion (`helper.abiVersion` compared with a constant, a
static JS `describe()`), never an observation of the selected
artifact.

## Decision

- **Direct dependency, one facade module.** `kanso-native-helper`
  depends on `agent-relay-node` by git rev with
  `default-features=false`, in an isolated `[workspace]`.
  `src/upstream.rs` is the only module naming upstream symbols,
  only the allowlist above; a source-scan test forbids the denied
  module paths (`relaycast::`, `daemon::`, `server::`, `fleet::`,
  `spawn::`, `send_to_spawned`, `send_spawned`, `queue::`,
  `router::`) anywhere in helper source. The former
  reimplementation modules (`app_server.rs`, `ws.rs`,
  `proxy_io.rs`) are deleted. Windows durability, the rollout
  trailer/hash chain and the facade protocol stay KANSO-owned —
  upstream has no contract for them.
- **Existing session only, scrubbed env.** Sends use
  `send_if_loaded` with `Hide::Never` through
  `SystemRunner::proxy_in_account(executable, home, sqlite_home)`;
  the Codex executable is the configured absolute
  `helper.codexExecutable` (no default, no PATH lookup). The
  upstream proxy inherits this process's environment (minus
  secrets) and runs in a temp cwd, so the helper scrubs its own
  environment to an allowlist with both homes pinned before
  connecting. The upstream client identifies as
  `agent-relay-desktop`; that is upstream's identity, recorded
  here so it is never mistaken for a KANSO client.
- **Deadline facade, narrow spawn grant.** Upstream
  `send_if_loaded` has no admit callback and returns `bool`
  only (its internal receipt is `pub(crate)`). So the JS side
  runs finalGate + consumePermit immediately before spawn, the
  helper request carries `messageId = correlationId`,
  `validUntilMs` and `codexExecutable`, and the helper refuses
  `permit_expired` before connecting. The grant handed to the
  spawned helper is narrowed at spawn to at most 25s from spawn
  (`SEND_SPAWN_GRANT_MAX_MS`), however far the permission/Pool
  lease deadline sits, so post-spawn revocation exposure is
  that capped window, never the full lease lifetime. Every
  spawned child (helper transport, describe, durability
  one-shot/lock holder, DPAPI reader) likewise receives only
  OS start variables with a deterministic system `PATH` (never
  inherited), no daemon secret, and an explicit cwd — never
  the daemon's ambient environment or working directory. The
  DPAPI reader spawns absolute system PowerShell, never a
  `PATH` lookup. The helper recomputes each phase timeout
  from the absolute `validUntilMs` after connect (cap 12s/phase,
  1s floor; no halving) and gates the actual turn/start write:
  a `TurnStartGate` buffers each WebSocket frame and forwards a
  turn/start (or thread/inject_items) frame only while
  `now < validUntilMs` re-read at the write; refusal forwards
  zero bytes of that frame (proven-not-submitted), a failure
  after forwarding is `submit_ambiguous`. Revocation that
  shortens validity after spawn cannot be observed by the
  one-shot helper without a JS fence channel; the gate enforces
  the absolute deadline pinned at spawn, and that limit is
  recorded, not described as closed.
  Outcomes: `Ok(true)` submitted, `Ok(false)` thread-not-loaded
  proven-not-submitted, `TurnError::Refused` proven-not-submitted,
  `TurnError::InDoubt` = `submit_ambiguous`, never resend.
- **Receipt stays KANSO-authoritative, upstream-corroborated.**
  The binding trailer + rollout hash chain decides; observeReceipt
  additionally requires `upstreamTurnId =
  RolloutSummary::turn_for(correlationId)` non-empty and in
  agreement, else `receipt_mismatch` / in_doubt.
  `RolloutSummary::idle()`/`recorded()` alone never prove
  idle/receipt. Live model/policy do not come from `read_one`
  (it exposes neither); they come from the session observation
  seam below, so readThread no longer reports null for them and
  preflight's `model_not_allowed` / `policy_mismatch` verdicts
  rest on observed live values.
- **Session observation seam (Owner-approved 2027-01-01).**
  Live model/policy are observed over the same existing-session
  proxy through a strict JSON-RPC whitelist, and nothing else:
  `initialize` (handshake only), `thread/loaded/list`,
  `thread/resume`, `mcpServerStatus/list` and `hooks/list`.
  The loaded list is a gate, checked first: `thread/resume` may
  be issued only for a thread id already present in that list,
  with `excludeTurns: true` and no overrides of any kind (no
  model, cwd, approval, sandbox or config override), purely to
  read the live model, approval policy, sandbox (including its
  network-access flag) and cwd from the response. This is
  observation of an already-loaded thread, and it is explicitly
  not resume-to-force-load: resuming a thread that is not
  already loaded — to load it, wake it or make it sendable —
  remains forbidden, and a thread absent from the loaded list
  fails closed without any resume attempt. The seam starts no
  turn (`turn/start` is not whitelisted) and sends no
  `thread/unsubscribe`; it disconnects the proxy when done.
  `policy.mcpServers` is the set of names of MCP servers whose
  `mcpServerStatus/list` status is connected — configured but
  disconnected servers are excluded, duplicates collapse, and
  comparison against the registered policy is set equality,
  never order-sensitive. `policy.hookTrust` is an aggregate
  over enabled hooks only, from `hooks/list`: `trusted` when
  at least one hook is enabled and every enabled hook is
  trusted, `untrusted` when any enabled hook is not trusted,
  and null when no hook is enabled (no hook trust to assert);
  disabled hooks do not affect the aggregate. Any
  non-whitelisted method, malformed or incomplete response,
  missing live field, unknown hook-trust state or timeout
  fails closed: the observation is refused and preflight
  blocks, never a synthesized or defaulted model/policy.
- **Process verification composes both sides.** Upstream
  `SystemProcesses` + `current_uid` + `process_sessions` +
  trusted-executable + actual process environment
  (`ProcessTable::command_line(pid).environment`; never parsed
  from command-line argument text) + login-problem-None,
  composed with the KANSO Windows pid/creation-time/image facts.
  `envProvenance` is `verified` only on a real observation of
  both pinned homes with no credential override, else `unknown`.
- **Observed describe qualification (finding 11).** The helper
  `describe` op reports the KANSO facade protocol
  `kanso-native-helper/1`, `abiVersion: 1` (facade protocol, not
  an upstream ABI — upstream exposes none and none is invented),
  repository/revision/features pin, `nativeLinked: true`,
  `upstreamCrate: agent-relay-node`,
  `relaycastBuildDependency: true`,
  `relaycastClientInstantiated: false`, `sessionMode:
  existing-proxy`, `hide: Never`, `loadedOnly: true`, platform,
  inspection and the exact op list. The builder matches the file
  digest FIRST (unpinned bytes are never executed), then spawns
  describe bounded to 5s with a scrubbed environment and strict
  shape, compares every field, and holds with
  `helper_describe_unavailable` / `helper_capability_mismatch` /
  `helper_abi_unsupported` before any native or server write.
  Config `abiVersion` alone qualifies nothing.
  `HelperNativeTransport.describe()` returns the cached observed
  describe or `native_unavailable`; static fabricated metadata is
  deleted.
- **Attribution.** `apps/local-node-daemon/NOTICE` records the
  linked Apache-2.0 crate (Copyright 2025 Agent Workforce
  Incorporated) and the Relaycast client-SDK build dependency at
  its rev. Before distribution, the full licence text and the
  generated dependency/licence inventory ride with the artifact.

## Consequences

- The helper now compiles and its Rust tests pass on Linux
  (`cargo check/build/test --locked`), and a real `Cargo.lock`
  for the pinned graph is committed. That is not Windows
  qualification: Windows qualification still builds it on the
  target machine, records `cargo tree` and the licence
  inventory, then re-runs the full matrix (proxy joins the
  exact existing session, env provenance, Windows durability,
  exact binary digest) before `qualified: true` may be
  recorded. Until then production stays fail-closed. The
  qualification matrix must also prove the session observation
  seam on the target: resume is issued only for an
  already-loaded thread with `excludeTurns` and no overrides,
  starts no turn, and the observed model/approval/sandbox/cwd,
  connected-MCP set and enabled-hook trust aggregate match the
  live session.
- Behaviour drift is now dependency-pinned: bumping the rev is a
  spec change plus requalification, never a string edit.
- The daemon keeps a single writer for journal/ACK; the helper
  holds no state between invocations (persistent lock aside).
- ADR-0045's evidence rules (observed-only facts, exact trailer,
  hash-chained receipt, digest-before-spawn) are retained; only
  its no-linkage premise is superseded.

## Alternatives considered

- Keep the zero-dependency reimplementation (ADR-0045):
  rejected — it reinvents the proven delivery path on a premise
  verification disproved, against the Owner's reuse direction.
- Vendor/extract upstream seam source: rejected — direct git
  dependency is feasible, so vendoring only adds maintenance and
  provenance blur.
- Wait for upstream `read_one` to expose model/policy, leaving
  them null and preflight permanently blocked
  `model_not_allowed`: rejected — the Owner approved observing
  the live session directly over the existing proxy instead,
  under the whitelist above.
- Resume a not-loaded thread to force it loaded so it can be
  observed or sent to: rejected, and still forbidden — the
  approved resume is observation-only on an already-loaded
  thread; loading or waking a thread is a lifecycle action
  this seam must never take.
- Instantiate the Relaycast client SDK: rejected — KANSO Relay
  owns queue/admission/claim/journal/ACK; the SDK stays an
  uninstantiated build-graph dependency, stated exactly that way
  in describe and NOTICE (never a bare `relaycast: false`).
