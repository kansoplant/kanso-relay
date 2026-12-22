# orca-wake — KANSO Relay ↔ Orca wake adapter (spike)

Status: **spike** on branch `spike/orca-wake-adapter`. Not merged, not
deployed, and the fallback automation ships **disabled**. Owner
approved opening this scope 2026-12-12; acceptance against real Orca
on the Windows host is run by Codex during independent review. The
binding interface spec is [`CONTRACT.md`](./CONTRACT.md).

## Purpose

An Orca-managed agent only acts when something wakes it. This adapter
watches the agent's KANSO Relay mailbox for pending queue entries and
wakes the agent so it can claim, process, and ACK the work itself.

## Invariants

- **Wake only.** Neither layer claims or ACKs. The woken agent claims,
  processes, then ACKs against Relay. Duplicate wakes are harmless.
- **KANSO Relay is the durable source of truth.** The adapter holds no
  task state; losing its state file can only cause a duplicate wake,
  never lost work.
- **No task logic in Relay core**, no DB/schema change, no file/image
  transfer.
- **No secrets or content in state or logs.** State and logs carry
  queue entry / message IDs and timestamps only — never the token,
  never message content.
- **Fast path sends via `orca orchestration send`**, never by typing
  into a terminal. Exactly one notification per entry within the
  cooldown.
- **The continuous watcher runs inside an Orca-owned controller terminal.**
  Orca supplies its ephemeral `ORCA_TERMINAL_HANDLE`; `watch` fails before
  probing Relay, acquiring Pool or opening an account terminal when that
  sender context is absent. Never persist or copy a terminal handle into
  configuration.
- **Fallback automation is initially disabled.** Its precheck wakes a
  session only when an entry stays pending beyond the grace period
  (default 60 s). Running the automation manually bypasses the
  precheck and is not the normal path.
- **Stale Orca handles are recovered by re-discovery** — never
  dual-send to old and replacement handles, never send to another
  workspace. Ambiguous workspace matches are an error, not a guess;
  zero matches never select another workspace.
- **The adapter targets Orca, not a provider.** Switching the
  Orca-managed provider must not change Relay-facing logic.

## Architecture — two layers

```
KANSO Relay ──probe (metadata only, no claim)──▶ watcher ──▶ Orca inbox
   ▲  source of truth                              │  fast path: orca
   │                                               │  orchestration send
   └── agent claims / processes / ACKs ◀── woken agent
                                                   │
              fallback: Orca automation (DISABLED) ┘
              precheck wakes a session only if an entry
              is still pending after the grace period
```

1. **Fast path (watcher).** `watch` polls Relay's pending queue
   (`GET /queue?status=pending`, metadata only) every `WAKE_POLL_MS`.
   For each entry not woken within `WAKE_COOLDOWN_MS`, it resolves the
   Orca agent for exactly `ORCA_WORKSPACE` and sends one wake via
   `orca orchestration send`. A successful send is recorded in the
   state file; a failed/unavailable Orca is **not** recorded, so the
   entry stays eligible for the next tick and for the fallback layer.
2. **Fallback (automation).** An Orca automation definition
   (`automation/orca-automation.template.json`, disabled by default)
   whose precheck is `node bin/orca-wake.mjs precheck`. Exit `0` wakes
   a session (some entry has been pending longer than
   `WAKE_GRACE_MS`); exit `3` skips with no model run; exit `1` is a
   probe error. This covers watcher downtime or a dead fast path.

Modules: `src/relay-probe.mjs` (WP-A), `src/orca-inbox.mjs` (WP-B),
`src/fallback.mjs` (WP-C), `src/state.mjs` + `src/watcher.mjs` +
`bin/orca-wake.mjs` (WP-D). Interfaces are fixed in `CONTRACT.md`.

3. **Pool auto-launch (opt-in, ADR-0021).** When no valid terminal
   exists for the exact workspace and `AUTO_LAUNCH_ENABLED=true`, the
   session supervisor acquires a Kanso Pool lease, validates the `tkN`
   profile and matching positive-safe-integer launcher pair (Pool decides
   runtime eligibility), creates a normal shell terminal in the exact
   worktree, then sends the fixed
   `codex-tk N -c check_for_update_on_startup=false` command in that
   shell. It activates the lease and waits for the Codex TUI to report
   ready before delivery (automated terminals disable the startup update prompt because
   updates are centrally managed; the adapter never auto-answers an
   update menu), activates the lease, waits for the terminal to
   report ready in `orca worktree ps --agent-wait --json` (exact
   worktree, agents[].address matched to the handle; blocked only
   from agents[].agentWait; state 'done' is ready only with a live
   PTY and no agentWait; trust agentWait reasons are blocked and
   never auto-answered/auto-trusted — Codex Homes must
   pre-provision trust for the configured repo or Pool must mark
   the profile ineligible; a just-created handle absent from ps is
   not-yet-registered inside a bounded 30s registration grace, not
   exited; after grace or prior presence, scoped `terminal list` must
   also confirm the handle is gone before exit/rotation), delivers
   the normal orchestration wake, and renews the lease while it owns
   the terminal. A plain shell does not satisfy Orca's TUI-idle
   condition, so the adapter does not wait on the shell; delivery still
   requires the exact `worktree ps` Codex-agent observation, so an
   omitted workspace/handle remains unready and the Codex TUI is never
   typed into.
   A held
   orchestration receipt (`recipient_delivery_held`) is not delivery:
   no wake cooldown is recorded and later ticks re-check readiness
   without sending duplicate mail. A deferred ready attempt reuses that
   tick's single authoritative health snapshot and retains lease renewal
   until the send result is definitive; transient Pool inspection failure
   remains pending for a later tick instead of dropping ownership. The
   live-bootstrap resume path also reuses its completed handoff check. The
   fast path is used only for an adapter-owned terminal that passes the health
   gate. A uniquely
   resolved unmanaged terminal is never woken, trusted, closed, or
   considered healthy: with auto-launch enabled it is bypassed for a
   checkpoint-bound takeover requiring explicit quiescence before a newly leased, adapter-owned launch; with auto-launch disabled it
   fails closed. An ambiguous target always fails closed and never
   launches. With no terminal, auto-launch enabled takes the same
   Pool-owned launch path, while auto-launch disabled returns
   `wake_unavailable`. Pool is never called for the owned fast path,
   so Pool downtime cannot break that delivery path.
   Auto-launch defaults off; rotation is bounded (default 3 per
   15 minutes); the lease token is memory-only and a restart with an
   orphan session enters reconcile-required instead of opening a
   duplicate terminal. Modules: `src/pool-client.mjs`,
   `src/terminal-launcher.mjs`, `src/session-supervisor.mjs`,
   `src/session-state.mjs`.

## Configuration

All configuration is via environment variables. The token is read
from the environment or a file and is never printed, logged, or
stored in state.

| Variable | Default | Meaning |
| --- | --- | --- |
| `KANSO_RELAY_URL` | `https://relay.cucmamxoi.com` | Relay base URL |
| `KANSO_RELAY_TOKEN` | — (required*) | Relay agent token |
| `KANSO_RELAY_TOKEN_FILE` | — | File containing the token (alternative to the env var; contents are trimmed) |
| `ORCA_BIN` | `orca.exe` on Windows; `orca` elsewhere | Orca CLI executable. Use the native `.exe` on Windows because the `.cmd` shim refuses message bodies. |
| `ORCA_WORKSPACE` | — (required for `watch`/`diagnose`) | Exact workspace path the Orca agent must match |
| `ORCA_AGENT_SELECTOR` | — | Optional agent selector within the workspace |
| `ORCA_TERMINAL_HANDLE` | supplied by Orca | Required for `watch`; the Windows supervisor obtains it by running the watcher inside an Orca-owned controller terminal. Never configure it manually. |
| `WAKE_COOLDOWN_MS` | `300000` | Minimum interval between wakes for the same entry |
| `WAKE_GRACE_MS` | `60000` | Fallback precheck grace period |
| `WAKE_POLL_MS` | `10000` | Watcher poll interval |
| `WAKE_STATE_PATH` | `~/.kanso-relay/orca-wake-state.json` | Wake registry file (IDs + timestamps only) |
| `WAKE_STATE_TTL_MS` | `86400000` | Registry entries older than this are pruned at watcher start |
| `AUTO_LAUNCH_ENABLED` | `false` | Pool auto-launch opt-in; only `true`/`false` accepted |
| `KANSO_POOL_URL` | `http://127.0.0.1:4273` | Kanso Pool base URL (loopback only, fail-closed) |
| `KANSO_POOL_TOKEN_FILE` | — | File containing the Pool token (preferred) |
| `KANSO_POOL_TOKEN` | — | Pool token (alternative; never printed) |
| `CODEX_TK_BIN` | `codex-tk` | Trusted local launcher name/path |
| `POOL_LEASE_TTL_SECONDS` | `120` | Lease TTL, bounded 30..600 |
| `AUTO_LAUNCH_MAX_ROTATIONS` | `3` | Max profile rotations per window |
| `AUTO_LAUNCH_ROTATION_WINDOW_MS` | `900000` | Rotation window (15 minutes) |
| `AUTO_LAUNCH_EXCLUDE_PROFILES` | — | Explicit operator exclusions only: comma-separated `tkN` profiles excluded from this watcher's Pool acquire requests; runtime failures never add exclusions or disable shared profiles |
| `WAKE_SESSION_STATE_PATH` | `~/.kanso-relay/orca-wake-session.json` | Non-secret session state (no tokens) |

\* One of `KANSO_RELAY_TOKEN` / `KANSO_RELAY_TOKEN_FILE` is required;
without a token every command exits `1` with setup guidance (the
token value itself is never echoed).

## Usage

Requires Node ≥ 20. No dependencies to install.

```bash
cd apps/orca-wake

# Pending-entry metadata as JSON. Exit 0 = pending, 3 = none, 1 = error.
node bin/orca-wake.mjs probe

# One watcher tick (probe + wake), then exit. Exit 0, or 1 on probe error.
node bin/orca-wake.mjs watch --once

# Continuous watcher: JSON-lines metadata logs, Ctrl+C / SIGTERM stops cleanly.
node bin/orca-wake.mjs watch

# Fallback precheck. Exit 0 = wake, 3 = skip, 1 = probe error.
node bin/orca-wake.mjs precheck

# Config / Relay / Orca health as JSON (token presence only, never the value).
node bin/orca-wake.mjs diagnose
```

Exit codes are shared across `probe`/`precheck`: `0` = pending work,
`3` = no work / within grace (skip, no model run), `1` = error.

## Install — Windows + Orca

For the reusable named-instance installer, ignored `.local` layout,
Scheduled Task supervision, health checks, two-message live acceptance and
troubleshooting, see
[`docs/deployment/orca-watcher.md`](../../docs/deployment/orca-watcher.md).
The installer also copies `operator-guide.md` into each named instance. Treat
the visible controller tab as an operational process: leave it open during
normal operation; stop the exact Scheduled Task before intentionally closing
it. An accidental close is recovered with a bounded restart and must not be
repeated five times inside 15 minutes.

The watcher runs **locally on the Windows host where Orca runs** —
it must be able to execute the `orca` CLI against the local Orca
installation. Nothing here is deployed server-side.

1. Install Node ≥ 20 on the Windows host and check out this branch.
2. Set the environment (PowerShell example; use a token file so the
   token does not land in shell history):

   ```powershell
   $env:KANSO_RELAY_TOKEN_FILE = "$HOME\.kanso-relay\token.txt"
   $env:ORCA_WORKSPACE = "C:\path\to\the\agent\workspace"
   # optional: $env:ORCA_BIN, $env:ORCA_AGENT_SELECTOR, WAKE_* tuning
   ```

3. Verify wiring before starting anything long-lived:

   ```powershell
   node bin\orca-wake.mjs diagnose   # config + Relay probe + Orca target
   node bin\orca-wake.mjs probe      # pending metadata, if any
   node bin\orca-wake.mjs watch --once
   ```

4. Run the watcher under whatever local supervisor the host already
   uses (e.g. a scheduled task at logon, or a terminal session):
   `node bin\orca-wake.mjs watch`. It logs one JSON line per event
   (metadata only) and stops cleanly on Ctrl+C / SIGTERM.

### Fallback automation — disabled by default

`automation/orca-automation.template.json` is a **template** for the
Orca automation fallback and ships **disabled**. Do not enable it as
part of installing the watcher. Enabling is a separate step that
requires Owner approval. Orca 1.4.267's automation CLI was verified
during acceptance: create the disabled automation with
`orca automations create --trigger "* * * * *" --precheck ...
--provider codex --workspace <exact-selector> --reuse-session --disabled`.
Use the workspace-root-relative precheck command
`node apps/orca-wake/bin/orca-wake.mjs precheck`. The Orca app
environment must provide `KANSO_RELAY_TOKEN` or
`KANSO_RELAY_TOKEN_FILE`, just as the watcher environment does. Use
a prompt restricted to reading/processing the Relay inbox, and only
then flip it from disabled to enabled. Do not use a manual
"run automation" action as the normal path — it bypasses the
precheck and wakes a session even when there is no pending work.

## Rollback

1. Disable the Orca automation (if it was ever enabled).
2. Stop the watcher process (Ctrl+C / SIGTERM, or remove its
   scheduled task).
3. Optionally delete the state file (`WAKE_STATE_PATH`); it holds only
   entry IDs and timestamps.

Rollback has no Relay-side effect: pending entries simply stay
pending in Relay until the agent next runs by other means. No schema,
data, or Relay configuration was changed by this spike.

## Diagnostics

- `node bin/orca-wake.mjs diagnose` — per-part JSON status: config
  (token present or not, never the value), Relay probe result with
  pending count, and Orca target resolution. Exit `0` only if Relay
  and Orca are both OK, `1` otherwise.
- `probe` exit `3` with `{"entries":[]}` means Relay is reachable and
  the mailbox is empty — that is healthy, not an error.
- Watcher logs: `wake-sent`, `wake-skipped-cooldown`,
  `wake-unavailable` (Orca could not be woken; entry not recorded,
  fallback remains responsible), `probe-error` (Relay unreachable;
  watcher keeps polling), plus a `tick` summary per poll. All lines
  are metadata only.
- A corrupt state file is renamed to `<statePath>.corrupt-<timestamp>`
  and the watcher starts with a fresh registry instead of crashing;
  the worst case is one duplicate wake per pending entry.

## Real-Orca verification

Verified on Windows against Orca 1.4.267:

- target discovery uses `orca terminal list --worktree
  path:<exact-workspace> --json`; returned `worktreePath` values are
  rechecked exactly and `handle` is the wake address;
- wake delivery uses native `orca.exe orchestration send --to ...
  --subject ... --body ... --json`;
- automation creation uses CLI flags, including `--precheck`,
  `--workspace`, `--reuse-session`, and `--disabled` (this JSON file is
  a reviewed configuration template, not an importable Orca schema).

The pending Relay → Orca wake acceptance passed with one wake and a
cooldown-suppressed second tick. Still pending before enabling: repeat
the flow after switching the Orca-managed provider.

## Acceptance checklist (maps to CONTRACT.md)

Stub-tested in this repo (`node --test test/`):

- [x] Empty queue → no wake
- [x] One entry → exactly one wake, wake text carries the entry ID
- [x] Duplicate polls within cooldown → still one wake
- [x] Orca unavailable → entry unrecorded, next tick retries;
      fallback evaluation wakes after the grace period
- [x] Precheck within grace → exit 3; past grace → exit 0;
      probe error → exit 1 without throwing
- [x] Restart → registry persists across instances, cooldown holds
- [x] Corrupt state file → renamed aside, fresh registry, no crash
- [x] State and logs contain no token and no message content
- [x] Stale handle → re-discovery, single send, wrong workspace
      never selected (WP-B tests)

For Codex on the Windows host (real Orca):

- [x] Confirm Orca CLI surface; adjust `listArgs`/`sendArgs` defaults
- [x] Confirm automation CLI; keep automation disabled until
      Owner approves enabling
- [x] Pending Relay entry wakes the agent with no manual input
- [ ] Provider switch in Orca does not change Relay-facing behaviour

## Watcher health gate and lifecycle (incident 2026-12-13)

Routing is explicit: `ORCA_RECIPIENT_HANDLE` maps to the exact
canonical workspace in `ORCA_WORKSPACE`. The adapter never guesses
the active worktree or nearest live terminal, and a wake addressed
to another recipient fails closed.

Before delivering a wake into an existing terminal **or** opening a
new one, the pre-delivery health gate (`src/health-gate.mjs`) consumes
one validated watcher snapshot: live process, fresh heartbeat, exact
workspace, exact recipient, and an independently held process identity.
It also checks exact-workspace terminal identity, authoritative Pool
profile status for an adapter-owned lease, terminal not quota-exhausted /
usage-limited / action-required, and recent claim/ACK progress
healthy. Unhealthy adapter-managed leased terminals rotate with a
bound (default max 3 rotations per 15 minutes), closing only an explicitly retired idle owned terminal under ADR-0025, never abruptly killing active work, redelivering the same IDs-only wake text (same message
ID / idempotency key). Legacy terminals, including registered known
handles, fail closed for operator reconciliation: registration is
routing/profile metadata only and never synthesizes availability or
authorizes automatic delivery/rotation.

Pool reports a reserved or active leased profile as `in_use`. The
adapter accepts that status only when Pool's bounded UUID lease ID and
`reserved`/`active` phase exactly match its in-memory lease; missing,
malformed, or mismatched identity remains fail-closed. A pre-delivery
failure retains only the non-secret session identity through the lease
expiry/grace, preventing a second launch beside an unverified terminal.

The watcher writes a PID/heartbeat record (`WAKE_PID_PATH`, default
`~/.kanso-relay/orca-wake.pid.json`), refuses a duplicate live
watcher, cleans up a stale PID record on start, and heartbeats every
tick. The fallback precheck detects a stale watcher (dead process or
stale heartbeat), not only stale pending entries. Restart policy for
the supervising service / Scheduled Task recommends a stale-watcher
restart with bounded exponential backoff (5s doubling, cap 120s), and
stops after 5 actual restarts in 15 minutes for operator reconciliation
(`src/watcher-lifecycle.mjs`). Health observation is pure: `precheck`
and `diagnose` never record attempts or consume this budget. Restart
execution and its post-success ledger write are explicitly deferred to
an authorized external supervisor; this adapter does neither here.

Config discovery for `scripts/relay-agent.mjs`: explicit
`KANSO_RELAY_AGENT_CONFIG` wins; otherwise the canonical workspace is
resolved from `git rev-parse --git-common-dir`. It never searches
worktrees for the one holding branch `main`.

### Acceptance probe (requires separate Owner authorization)

Restart/deploy of the watcher is **not** part of this change and
needs separate Owner authorization. Authorized probe: (1) record
watcher PID/heartbeat and queue state; (2) restart the watcher via
its service/Scheduled Task; (3) confirm stale-PID cleanup log and a
fresh heartbeat; (4) send one real Relay message to the routed
recipient; (5) verify exactly one healthy terminal receives the
wake, claim/ACK completes, lease returns to 0, and no duplicate
terminal opens; (6) repeat with a quota-exhausted terminal present
and verify bounded rotation to a fresh Pool terminal with the same
message ID. Roll back by stopping the watcher and restoring the
previous build; Relay entries remain queued safely throughout.

### PR #5 review rework (2026-12-13)

- Entry/message/recipient metadata forwards through the public
  supervisor API (`ensureWakeTarget`) end to end; recipient mismatch
  fails closed, no-progress tracking keys on real entry IDs. Active turns
  and idle external waits are not retired for pending age. An observed
  idle grace raises attention/reminders only (ADR-0026).
- After rotation the adapter-owned terminal handle is authoritative:
  wakes go to that exact handle even while the old terminal is still
  alive; live terminals are never re-scanned/guessed.
- Health gate applies to every existing/legacy terminal, including
  with auto-launch off; unknown profile/status fails closed for
  operator reconciliation. No legacy bypass.
- `watch --once` removes its own PID record on exit (including probe
  error). Fallback precheck never wakes a model on an empty queue,
  even with a stale watcher (`watcher-stale-no-pending`, restart
  recommended instead).
- Watcher PID record carries workspace/recipient/process identity;
  liveness validates all three using OS-observed process-start identity
  as the PID-reuse guard. Diagnose/precheck surface a pure bounded
  restart recommendation without writing the restart ledger. Only an
  authorized supervisor records a completed restart; restart/deploy is
  not executed here.

Rework round 2 (consolidated): `ORCA_RECIPIENT_HANDLE` is mandatory —
omitted configured or entry recipient fails closed. One
HealthSnapshot provider assembles all gate observations; unknown
Pool/profile health is never healthy. One shared held-delivery state
machine covers launched/owned/existing targets: held mail is never
resent; age raises attention after the bound without retirement. Restart
bound is read from a supervisor-owned persisted restart ledger with
independent workspace/recipient/OS-process-identity validation. Health
observation never writes it; recording is explicit after a real restart.

Final P1 hardening: automatic rotation and delivery health are
available only for adapter-owned leases whose status was read from
Pool. Known/legacy terminals are never delivery targets; auto-launch
requires explicit unmanaged-session retirement before a new owned
terminal, while auto-launch-off requires operator reconciliation.
Every send gate consumes one watcher-health snapshot validated from
the heartbeat record against the live process and OS-observed process
start identity; PID equality alone is not accepted.

## Checkpoint-bound takeover (ADR-0025)

New Pool terminals must complete an epoch/checkpoint handshake before receiving Relay work. The prior reader is fenced and explicitly quiesced first. If the recorded predecessor is already gone, only two exact-worktree absence observations spanning 330 seconds plus its matching clean-main checkpoint (maximum age 30 minutes) may substitute for retirement; reappearance, unknown liveness or invalid evidence fail closed. The replacement still verifies its packet/checkpoint and submits a resume receipt. Only the active terminal can use the inbound helper. Cleanup closes only an explicitly retired adapter-owned idle terminal. See [ADR-0025](../../docs/adr/0025-checkpoint-bound-coordinator-takeover.md) and the [operator template](templates/windows/coordinator-handoff.md) for migration, initialization, commands and fail-closed recovery. Local helper fencing is not server credential revocation. Updating code/templates does not deploy the watcher or change auto-launch/fallback values.
