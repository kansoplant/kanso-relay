# Production launcher + AgentWorkforce reuse map

Owner direction (2027-01-01): AgentWorkforce has already proven the
local delivery path, so reuse it as much as licence/architecture
allow instead of reinventing it. KANSO keeps server, queue,
identity, audit, admission, journal and ACK as the sole authority
and writes only the thin adapter still needed. The daemon replaces
the flawed local watcher mechanism once it runs and proves itself;
old and new do not run in parallel indefinitely.

This document is the reuse map required by the launcher plan v3:
every seam, what is reused (pinned revision + licence), what is a
KANSO thin wrapper, what is KANSO-only, and why.

## Direct reuse: what is linked, what is not

The native helper directly links the pinned upstream crate
`agent-relay-node` (`AgentWorkforce/relay` at
`6c500d5f3b5f1407c476ad84a647087d1840c73a`,
`crates/relay-node`, Apache-2.0, `default-features=false` so the
upstream binaries are excluded) as a Cargo git dependency in an
isolated workspace. No vendoring, no BUSL-1.1 code. Only the
allowlisted public symbols (`src/codex-b/contract.mjs`
`SEAM_ALLOWLIST`, all under `agent_relay_node::relay::`) are
named, in exactly one module
(`native/kanso-native-helper/src/upstream.rs`); a source-scan
test forbids the denied module paths in helper source.

The Relaycast dependency in the upstream build graph (rev
`a7433eb24ab42d1106bf6a52edb956051a370cc5`) is the
`packages/sdk-rust` client SDK: Apache-2.0, library-only, not a
server and not a queue. KANSO names no Relaycast types and
instantiates no client; helper `describe` reports
`relaycastBuildDependency: true` and
`relaycastClientInstantiated: false` — never a bare
`relaycast: false`. KANSO Relay remains the sole queue,
admission, claim, journal and ACK authority (ADR-0047,
superseding ADR-0045; attribution in `../NOTICE`).

Honesty limits that remain: the helper compiles and its Rust
tests pass on Linux with a committed `Cargo.lock`, but no
Windows binary is qualified yet. Windows qualification builds
it on the target machine, records `cargo tree` plus the
licence inventory and the exact binary digest. Live
model/policy are not read from upstream `read_one` (it exposes
neither); they are observed through the Owner-approved session
observation seam over the existing proxy (ADR-0047), so
readThread reports observed values and preflight's
`model_not_allowed` / `policy_mismatch` verdicts rest on the
live session — still fail-closed when observation fails, never
a waived check.

## Reuse map

| Seam | Reused / wrapper / KANSO-only | Pin + licence | Reason |
| --- | --- | --- | --- |
| Existing-session delivery + session observation: proxy connect, `loaded_threads`/`try_loaded_threads`, websocket `frame`/`upgrade_request`/`Decoder`, `send_if_loaded` with `Hide::Never`, rollout summary `load`/`turn_for`, process/session verify; live model/policy via the whitelisted JSON-RPC observation seam on the same proxy (`initialize`, `thread/loaded/list` gate, `thread/resume` with `excludeTurns` and no overrides on an already-loaded thread only, `mcpServerStatus/list`, `hooks/list`) | **Direct reuse** for the proxy/session seam: linked `agent-relay-node` via `native/kanso-native-helper/src/upstream.rs`, thin KANSO facade (deadline, trailer/hash-chain receipt, describe, observation whitelist) + JS wrapper `src/codex-seam/helper-transport.mjs` | `AgentWorkforce/relay` `6c500d5f3b5f1407c476ad84a647087d1840c73a`, Apache-2.0, `default-features=false`; Relaycast client SDK `a7433eb2` Apache-2.0 build dependency only, never instantiated | Proven local delivery path, reused not reinvented. Denylisted upstream capabilities (serve, core, cloudClient, relaycastClient, plugins, telemetry, fleet, steer, send_to_spawned/send_spawned, queueSend, autoAcceptApproval) are never named or instantiated. |
| Launcher shape: config schema, dependency builder, composition wiring | KANSO thin wrapper (`src/launcher/`) | — | Upstream launcher/serve shape is denylisted (it owns its own queue); KANSO config must pin registration/binding/helper hash and fail closed. Only the shape (one builder, config-driven wiring) is followed. |
| Preflight / dry-run + evidence | KANSO-only | — | Capability-limited observation with KANSO blocker codes and hash-only evidence has no upstream equivalent; upstream has no KANSO fence/outstanding semantics. |
| Windows durability: LockFileEx single-writer, ACL inspection, anchor publication | KANSO-only helper primitives (`src/durability/`, helper `windows*.rs`) | — | No allowlisted upstream seam covers Win32 durability for the KANSO journal; custom helper justified here. |
| Pool lease/quota authority | KANSO-only observe wire client (`src/launcher/pool-observe-client.mjs`) | — | Upstream fleet/account selection is denylisted; KANSO Pool is the sole eligibility/lease owner and the daemon only observes, never acquires/renews/releases. |
| Registration cache, credential references (env name / DPAPI file) | KANSO-only | — | Server record is source of truth; successor binding needs separate Owner approval, no inheritance. |
| Server, queue, identity, audit, admission, journal, claim, ACK | KANSO-only authority | — | The whole point of the boundary: AgentWorkforce never becomes a second authority. |

Attribution for the linked Apache-2.0 crate and the Relaycast
client-SDK build dependency is retained in `../NOTICE`. Before
the helper artifact is distributed or run outside qualification,
that NOTICE must carry the full Apache-2.0 licence text and the
generated dependency/licence inventory (Cargo.lock + cargo tree
from Windows qualification).

## Launcher contract summary

- Config: `composition.launcher` with `schemaVersion: 1`
  (`config/launcher-config.schema.json` is the contract; unknown
  version/key fails closed `config_schema_unsupported`,
  `REPLACE_*` placeholders rejected, secrets by reference only).
  The same schema and the single builder
  (`src/launcher/builder.mjs`) serve `run` and `preflight`.
- `preflight --config <file> [--evidence <file>]
  [--approve-outstanding-check-write]` is capability-limited: the
  builder's observe capability exposes only health, mailbox-fence
  status and outstanding-check — no claim/submit/ACK/fence/CAS/
  recovery port exists to call. The journal is scanned read-only;
  the only local write is the evidence JSON. Exit codes: 0
  pre-fence ready, 2 blocker list, 3 config invalid.
  `exactRunReady` is always `not_evaluated` in preflight evidence.
- Outstanding-check may write server-side registration/journal-
  anchor metadata, so it is a disclosed write: at most once, only
  after every other check passes, only when the approval flag
  names it, with request/response hashes in evidence. Otherwise
  blocker `outstanding_check_write_not_approved`.
- Native readiness comes from observed facts, not config
  declarations: helper digest match first (unpinned bytes are
  never executed), then a bounded 5s `describe` observation
  compared field-by-field (`helper_describe_unavailable` /
  `helper_capability_mismatch` / `helper_abi_unsupported` hold
  before any server write; config `abiVersion` is the KANSO
  facade protocol and qualifies nothing alone), then observed
  process/session facts. `helper.codexExecutable` is a required
  absolute path with no default. `envProvenance=unknown` is
  blocker `env_provenance_unknown` with no waiver. Model/policy
  are observed live through the session observation seam below
  (upstream `read_one` exposes neither), so `model_not_allowed`
  and `policy_mismatch` are verdicts on observed values, and a
  failed observation blocks instead of defaulting.
- Session observation seam (Owner-approved, ADR-0047): a strict
  JSON-RPC whitelist on the existing proxy — `initialize`,
  `thread/loaded/list`, `thread/resume`,
  `mcpServerStatus/list`, `hooks/list` — and no other method.
  The loaded list gates resume: `thread/resume` is issued only
  for a thread already in that list, with `excludeTurns: true`
  and no overrides (no model, cwd, approval, sandbox or config
  override), only to observe the live model, approval policy,
  sandbox (including its network-access flag) and cwd. That is
  observation of an already-loaded thread, explicitly distinct
  from resume-to-force-load, which remains forbidden: a thread
  absent from the loaded list fails closed with no resume
  attempt, and the seam never loads or wakes a thread. It
  starts no turn and sends no `thread/unsubscribe`.
  `policy.mcpServers` is the set of connected MCP server names
  from `mcpServerStatus/list` (configured-but-disconnected
  excluded, duplicates collapsed, compared to the registered
  policy as a set, never order-sensitive).
  `policy.hookTrust` aggregates enabled hooks only from
  `hooks/list`: `trusted` when at least one hook is enabled
  and all enabled hooks are trusted, `untrusted` when any
  enabled hook is not trusted, null when no hook is enabled;
  disabled hooks do not count. Malformed/incomplete responses,
  missing live fields, unknown hook-trust states and timeouts
  fail closed.
- A retired predecessor binding (tk11) with an unapproved
  successor (tk5) reports `binding_changed`; fixtures only, no
  credential/registration inheritance, no silent rebind.
- Pool observe wire contract: `GET {endpoint}/pool/observe?
  registrationId=<uuid>` returning the schema validated in
  `pool-observe-client.mjs`. If the Pool service does not
  implement that surface yet, preflight fails closed
  (`pool_unavailable` / `pool_response_invalid`); the daemon never
  substitutes an in-memory Pool and never calls
  acquire/renew/release.
- Narrow spawn grant: every spawned child (helper transport,
  describe, durability one-shot/lock holder, DPAPI reader)
  receives only OS start variables with a deterministic system
  `PATH` (never inherited), no daemon secret, and an explicit
  cwd. The send grant handed to the helper is capped at spawn
  to 25s (`SEND_SPAWN_GRANT_MAX_MS`), however far the
  permission/Pool lease deadline sits.
- Provisioning (state root, journal/anchor, registration cache,
  successor binding), merge, deploy, Windows dry-run execution,
  exact-run and cutover each remain separately approved steps.
