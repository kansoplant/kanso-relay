# Orca wake adapter — spike contract

Status: spike on branch `spike/orca-wake-adapter`. Not merged, not
deployed, automation disabled. Owner approved opening this scope
2026-12-12; acceptance against real Orca (Windows) is run by Codex
during independent review.

## Invariants (from the work packet)

- KANSO Relay is the durable source of truth. This adapter only wakes.
- Neither wake layer claims or ACKs. The woken agent claims, processes,
  then ACKs. Duplicate wakes are therefore harmless.
- No task logic in Relay core; no DB/schema change; no file/image.
- Never log or store the token or message content. State and logs carry
  queue entry / message IDs and timestamps only.
- Fast path sends via `orca orchestration send`, never by typing into a
  terminal. Exactly one notification per entry within the cooldown.
- Fallback automation is initially disabled; its precheck wakes a
  session only when an entry stays pending beyond the grace period
  (default 60 s). `automations run` is not the normal path (it bypasses
  the precheck).
- Stale Orca handles are recovered by re-discovery; never dual-send to
  old and replacement handles; never send to another workspace.
- The adapter targets Orca, not a provider. Switching the Orca-managed
  provider must not change Relay-facing logic.

## Module ownership

| WP | Files |
| --- | --- |
| A — Relay pending probe | `src/relay-probe.mjs`, `test/relay-probe.test.mjs` |
| B — Orca inbox fast path | `src/orca-inbox.mjs`, `test/orca-inbox.test.mjs` |
| C — Automation fallback | `src/fallback.mjs`, `test/fallback.test.mjs`, `automation/orca-automation.template.json` |
| D — State, watcher, CLI, docs | `src/state.mjs`, `src/watcher.mjs`, `bin/orca-wake.mjs`, `test/state.test.mjs`, `test/watcher.test.mjs`, `README.md`, `CHANGELOG.md` (repo root, Unreleased entry) |

`package.json` and this contract are coordinator-owned.

## Interfaces

### WP-A `src/relay-probe.mjs`

```js
export class ProbeError extends Error { /* .code: 'http'|'network'|'parse' */ }
export async function probePending({ relayUrl, token, fetchImpl = fetch, limit = 50 })
// -> { entries: [{ entryId, messageId, recipientHandle, pendingSince, attemptCount }] }
```

- `GET {relayUrl}/queue?status=pending&limit={limit}` with
  `Authorization: Bearer <token>`. Metadata only; this endpoint does not
  claim and returns no message content (docs/api/rest.md §5.7).
- Response is `PaginatedResponse<QueueEntryDto>`:
  `{ data: [...], total, limit, offset }`; tolerate a bare array.
- Copy only the metadata fields above (`id` -> `entryId`,
  `createdAt` -> `pendingSince`). Drop anything else, even if present.
- Errors never contain the token or response body content beyond the
  HTTP status.

### WP-B `src/orca-inbox.mjs`

```js
export class OrcaUnavailableError extends Error {}
export function buildWakeText({ entryId, messageId, recipientHandle }) // IDs only, no content
export function createOrcaInbox({ orcaBin = 'orca', workspacePath, agentSelector, execImpl, listArgs, sendArgs })
// -> { resolveTarget(), sendWake({ handle, text }), wakeOnce({ text }) }
```

- `execImpl(cmd, args)` returns `Promise<{ code, stdout, stderr }>`;
  default implementation uses `node:child_process` `execFile` (no shell).
- `resolveTarget()` discovers the agent for exactly `workspacePath`
  (and `agentSelector` when given). Zero or ambiguous matches throw
  `OrcaUnavailableError` — never guess another workspace.
- `sendWake` runs `orca orchestration send` to the resolved handle.
  A receipt means wake acceptance only, not Relay processing/ACK.
- The fixed IDs-only wake guidance tells the recipient to act
  immediately and not stop after merely reporting the notification;
  ACK remains conditional on successful idempotent processing.
  When Relay env vars are absent in a linked worktree, the same fixed
  guidance locates the main worktree's non-secret
  `.local/relay-agent.local.json`, resolves its relative token-file
  path, and forbids printing/logging the token.
- `wakeOnce` = resolve + send; on a stale-handle failure it re-resolves
  once and, only if the first send definitively failed and the handle
  changed, sends once to the replacement. Never dual-send.

> VERIFIED on Windows with Orca 1.4.267: discovery uses `terminal list
> --worktree path:<exact-workspace> --json`, whose rows provide exact
> `worktreePath` and terminal `handle` values. Delivery uses native `orca.exe
> orchestration send --to ... --subject ... --body ... --json`.

### WP-C `src/fallback.mjs`

```js
export function evaluateFallback({ entries, now, graceMs = 60_000 })
// -> { shouldWake, reason, oldestAgeMs, staleEntryIds }
```

Pure function: wake iff at least one entry has been pending longer
than `graceMs`. `automation/orca-automation.template.json` is the
disabled-by-default Orca automation definition whose workspace-root
precheck is `node apps/orca-wake/bin/orca-wake.mjs precheck` and whose prompt is restricted to
reading/processing the Relay inbox. Orca automations are created through
CLI flags rather than importing this JSON template; the verified flags
include `--precheck`, `--workspace`, `--reuse-session`, and `--disabled`.

### WP-D state / watcher / CLI

```js
// src/state.mjs
export function createWakeRegistry({ statePath, ttlMs, now = () => Date.now() })
// -> { shouldWake(key, cooldownMs), recordWake(key), prune(), snapshot() }
```

- JSON file `{ version: 1, wakes: { [key]: { firstWakeAt, lastWakeAt, count } } }`,
  key = queue entry ID (fallback message ID). No content, no token.
- Atomic writes (tmp file + rename). Corrupt state file is renamed
  aside (`*.corrupt-<ts>`) and a fresh registry starts.
- `prune()` drops entries older than `ttlMs`.

```js
// src/watcher.mjs
export async function runTick({ probe, inbox, registry, cooldownMs, log })
// -> { probed, woken: [entryId], skippedCooldown: [entryId], unavailable: bool }
export async function runPrecheck({ probe, graceMs, now })
// -> { exitCode, shouldWake, reason, oldestAgeMs }
```

- `runTick`: probe -> for each entry, if `registry.shouldWake` then
  `inbox.wakeOnce(buildWakeText(...))` and `recordWake` on success.
  If Orca is unavailable, do not record the wake (the fallback layer
  remains responsible) and report `unavailable: true`.
- Exit codes (CLI `probe`/`precheck`): `0` = pending work (precheck
  passes), `3` = no work / within grace (skip, no model run),
  `1` = error.

CLI `bin/orca-wake.mjs`: `probe | watch [--once] | precheck | diagnose`.
Config via environment: `KANSO_RELAY_URL`, `KANSO_RELAY_TOKEN` or
`KANSO_RELAY_TOKEN_FILE`, `ORCA_BIN`, `ORCA_WORKSPACE`,
`ORCA_AGENT_SELECTOR`, `WAKE_COOLDOWN_MS` (default 300000),
`WAKE_GRACE_MS` (default 60000), `WAKE_POLL_MS` (default 10000),
`WAKE_STATE_PATH`, `WAKE_STATE_TTL_MS` (default 86400000).

## Acceptance mapping (packet §6)

Stub tests here cover: empty queue -> no wake; one entry -> one wake;
duplicate polls within cooldown -> one wake; Orca unavailable -> entry
unrecorded, fallback evaluation wakes after grace; stale handle ->
re-discovery, single send, wrong workspace never selected; restart ->
registry persists across instances; state/logs contain no token or
content. Real-Orca acceptance (probe wake without manual input,
provider switch) is for Codex on the Windows host.


## Pool launcher extension (ADR-0021, branch spike/orca-wake-pool-launcher)

Status: implemented with stub tests, not merged, auto-launch off by
default, fallback automation still disabled. Base:
`review/orca-wake-remediation` a3ebcc0. Real Windows/Pool acceptance
is run by Codex after push.

Modules: `src/pool-client.mjs` (health/acquire/activate/renew/
release/fail/refresh/profile, auth header, bounded errors, injectable
fetch and UUID generator),
`src/terminal-launcher.mjs` (exact-worktree `terminal create`, receipt
validation, argv-only spawn), `src/session-supervisor.mjs`
(`ensureWakeTarget`, renew/exit/reconcile/rotation budget),
`src/session-state.mjs` (non-secret persisted session + rotations).
`watcher.runTick` accepts an optional `ensureTarget`; without it the
legacy fast path is unchanged.

Behaviour: exactly one adapter-owned, health-validated terminal ->
fast-path wake, Pool never called. A uniquely resolved pre-existing
(unmanaged) terminal is never woken, trusted, closed, or used as
health evidence: with `AUTO_LAUNCH_ENABLED=true` it is bypassed and
the normal Pool-owned launch path is used; with auto-launch off it
fails closed for operator reconciliation. An ambiguous target fails
closed and never launches. No terminal + `AUTO_LAUNCH_ENABLED=false`
-> wake-unavailable, unchanged. No terminal + enabled -> Pool health -> acquire
(consumerId stable, UUID requestId, purpose `relay-wake`,
excludeProfiles, TTL bounded 30..600, default 120) -> validate a
`tkN` profile and matching positive-safe-integer launcher `N` (Pool is
authoritative for runtime eligibility) ->
`orca.exe terminal create --worktree path:<exact> --title <bounded>
--json` (a normal shell) -> `orca.exe terminal
send` the fixed `codex-tk N -c check_for_update_on_startup=false` ->
activate with bounded terminalRef -> require Codex TUI readiness ->
orchestration wake to the new handle -> renew per renewAfterSeconds.
The update-check override is a fixed trusted suffix: automated
terminals disable the startup update prompt because updates are
centrally managed, and no caller/API/config input may add or alter
config text. The adapter never auto-answers an update menu.
Readiness gate (rework round 2, real-E2E finding): a newly launched
terminal must report ready before the wake is sent, read from the
real `orca worktree ps --agent-wait --json` envelope scoped to the
exact worktree — agents[].address matched to the launched handle,
ready/started classified only from bounded agents[].state /
agents[].programStatus.state (live Orca reports programStatus as an
object {state, observedAt}; a bare string is tolerated), blocked
only from agents[].agentWait (agent-update-prompt / action-required /
trust reasons such as trust-prompt, which win over ready). Trust
menus are blocked only: the adapter never auto-answers a trust or
update menu and never auto-trusts; Codex Homes must pre-provision
trust for the configured repo, or Pool must mark the profile
ineligible. A 'done' state is ready only with
hasLivePty=true and no agentWait; a dead or missing PTY, or an
unrecognized agentWait, fails closed to unknown. Unrelated worktrees/agents
in the envelope never classify the handle; ambiguity is blocked, so
no wake is sent. Registration grace (real-E2E correction): a
just-created handle may not appear in `worktree ps` immediately, so
absence is 'absent' (unknown/not-yet-registered), not exited. After
prior presence (or a held/delivered wake) or a bounded 30s registration
grace, scoped `terminal list` must also confirm the handle is gone
before the supervisor classifies exit. A live handle remains pending
without rotation. Inside grace the gate keeps polling / later
ticks re-check the same terminal: no lease fail, no rotation, no
replacement acquire. A plain shell never satisfies Orca's TUI-idle
condition, so the fixed Codex command is sent after the validated
terminal-create receipt; an adapter-created handle still requires its
exact `worktree ps` Codex agent row before a wake. An action-required terminal is waited on,
never typed into. A held
orchestration receipt (`recipient_delivery_held`: mail stored, no
turn started) is not delivery and records no wake cooldown; the
lease keeps renewing and later ticks re-check terminal status
without sending duplicate mail, recording the wake only once a
ready/started state proves delivery. Pending delivery is bounded
(15 minutes), then the lease is failed with a bounded code.
Pool wire contract: health is `GET /api/v1/health`; every lease
mutation (activate/renew/release/fail) sends a fresh UUID `requestId`
plus `leaseToken`; release sends `outcome` in
completed|operator_stopped|adapter_shutdown|launch_failed; fail sends
`failureCode` in quota_exhausted|auth_failed|provider_unavailable|
rate_limit_probe_failed|terminal_launch_failed|terminal_exited_early
(`auth_required` maps to `auth_failed`, anything unknown maps to an
allowed code, never raw text). `NO_ELIGIBLE_PROFILE` arrives as HTTP
409 with `error.code`; only allowlisted error codes are read, the rest
of the body is discarded. During supervision each renew first calls
`POST /api/v1/refresh` and `GET /api/v1/profiles/:profile`; a leased
profile reporting quota_exhausted/auth_required is failed with the
valid code and replacement waits for the old terminal to exit.
Create/activate/wake failure reports `terminal_launch_failed`, records
no wake success, entry stays pending. Pool unreachable / no eligible
profile: no claim/ACK, no guessed profile, no terminal, bounded log
code, backoff retry. `quota_exhausted`/`auth_required` excludes the
profile; replacement only after the old terminal exited/quiesced.
Pool reports a reserved or active profile as `in_use`; that status is
healthy only when the bounded UUID lease ID and `reserved`/`active`
phase returned by `profile()` exactly match this supervisor's live
lease. Missing, malformed, or mismatched lease identity remains
unknown/fail-closed. A pre-delivery health failure retains the
non-secret session record until its expiry/grace so the next tick
reconciles rather than launching beside the unverified terminal.
Rotation default max 3 per 15 minutes per workspace, then stop with
diagnostic. Graceful shutdown releases with `adapter_shutdown`.
Lease token is memory-only; restart with an orphan session record
enters reconcile-required until orphan TTL + grace. Never close/kill
an unverified terminal; never switch UI focus.

Config (fail-closed): `AUTO_LAUNCH_ENABLED=false`,
`KANSO_POOL_URL=http://127.0.0.1:4273` (loopback only),
`KANSO_POOL_TOKEN_FILE` preferred over `KANSO_POOL_TOKEN`,
`CODEX_TK_BIN=codex-tk`, `POOL_LEASE_TTL_SECONDS=120`,
`AUTO_LAUNCH_MAX_ROTATIONS=3`, `AUTO_LAUNCH_ROTATION_WINDOW_MS=900000`,
optional validated `AUTO_LAUNCH_EXCLUDE_PROFILES` (comma-separated
`tkN`, scoped to this consumer's acquire request; never a global disable),
`WAKE_SESSION_STATE_PATH`. Diagnose reports Pool token present/absent
only. Pool token never enters Relay messages, git, logs, state or
command lines. No auth.json/CODEX_HOME/email/account ID exposure; no
9Router/CLIAPI calls.

## Watcher health gate extension (incident 2026-12-13)

- Exact routing: recipient handle -> exact canonical workspace,
  explicit configuration only; no active-worktree guessing.
- Mandatory pre-delivery health check before waking an existing
  terminal or opening a new one (watcher alive, identity/profile
  known, not quota-exhausted/action-required, progress healthy).
- Bounded rotation (default 3/15 min) for adapter-managed leased
  terminals only; never kill the old terminal. An unmanaged uniquely
  resolved terminal is bypassed for a new owned launch only when
  auto-launch is enabled; otherwise it fails closed for operator
  reconciliation. Ambiguity never launches. Redelivery carries the
  same message ID / idempotency key, IDs only.
- Watcher PID/heartbeat lifecycle with stale-PID cleanup; fallback
  detects stale watcher, not only stale pending entries; pure bounded
  restart recommendation for the supervising service/Scheduled Task.
  Precheck/diagnose never record restart attempts. An authorized
  supervisor records only a completed restart; execution and recording
  are deferred outside this adapter change.
- Config discovery via explicit path or Git common-dir, never
  branch-main worktree search.
- Restart/deploy requires separate Owner authorization with the
  acceptance probe in README.md; not executed by this change.

- Rework: metadata forwarding through public supervisor API, owned
  target preserved after rotation with old terminal alive, health
  gate for every existing/legacy terminal (unknown fail-closed),
  `watch --once` PID cleanup, no model wake on empty queue/stale
  watcher, watcher identity (workspace/recipient/OS-observed process)
  validation with a pure bounded restart recommendation in diagnostics.
- Rework round 2: mandatory recipient handle (omitted fails closed),
  single HealthSnapshot provider (unknown health never healthy),
  shared held-delivery state machine (no resend, no-progress bound),
  supervisor-owned persisted restart ledger with independent identity
  validation; observation is read-only and completed-restart recording
  is explicit.
- Final P1 gate: only adapter-owned leases with authoritative Pool
  profile status may deliver or rotate automatically. Known/legacy
  registrations remain operator-reconciliation metadata. The single
  pre-delivery watcher snapshot requires a live process, fresh
  heartbeat, exact workspace, exact recipient and independently
  observed process identity; PID-only equality is insufficient.

## Current takeover contract ? ADR-0025

The historical launch-only notes above are superseded for Coordinator replacement by ADR-0025: serialize/fence inbound helpers, explicitly quiesce the prior session and publish its indexed checkpoint before acquiring a replacement; bind the new exact terminal/epoch, require its verified checkpoint receipt, then deliver work. Close only the explicitly retired adapter-owned idle predecessor and verify removal. Unmanaged or uncertain sessions require operator reconciliation. Auto-launch and fallback defaults remain unchanged. See the operator template for bootstrap/retirement commands and upgrade constraints.
