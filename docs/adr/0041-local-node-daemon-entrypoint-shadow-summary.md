# ADR-0041 — Local Node Daemon entrypoint and passive shadow summary

Status: proposed for Codex review (Owner approved writing code per
the 2026-12-29 activation packet R1–R6, workstream A; no merge,
deploy, real shadow run, canary or cutover is approved by this ADR).

## Context

ADR-0040 shipped the narrow Relay client and runner with no
production entrypoint, and its shadow mode read pending via
`GET /queue` — which requeues expired leases first, so it is not a
passive observation (packet R5). Activation needs an official
entrypoint, a side-effect-free own-recipient observation source, a
single-instance guard and bounded shadow looping before any Gate 2
shadow run can even be proposed.

## Decision

- Server: `GET /queue/shadow-summary` (queue module, same
  bearer + reject-viewer guards as `/queue`) returns
  `{ version: 1, snapshotAt, counts: { pending, claimed, deadLetter } }`
  from one `SELECT` scoped by recipient + tenant derived from the
  agent token and by the explicit sender allowlist carried as 1–16
  repeated `senderId` UUID query values (AC-04; missing, duplicate,
  invalid or extra parameters are rejected with 422, and the
  response echoes `senderAgentIds`). A recipient parameter is
  rejected, so cross-recipient reads are inexpressible,
  sends `Cache-Control: no-store`, and the queue handler performs no
  requeue, claim, renew, ACK, admission, evidence or audit write and
  reads no content. Honest boundary: the pre-existing bearer auth
  layer may refresh the token's `lastUsedAt` (throttled) on success
  and audits auth failures; that auth behaviour is unchanged and is
  outside the queue handler's side-effect-free contract. This is an
  explicit auth-bookkeeping exception that must be Owner-accepted
  before Gate 2; until then the whole HTTP request must not be
  called side-effect-free.
- Daemon modes are `disabled | shadow | single_route`, default
  `disabled`. Config files must carry `version: 1` and an explicit
  mode; unknown fields are rejected at every level; secrets are
  env-var names only. `enabled: true` with `mode: disabled` is a
  contradiction and fails closed.
- Production entrypoint `apps/local-node-daemon/src/entrypoint.mjs`
  with `check-config` / `run-once` / `run --config <file>`. Disabled
  makes no network call in any command. `single_route` composes
  the real handler through the production composition factory
  (AC-03, ADR-0042) from the versioned `composition` config
  object; a missing composition object, unlinked native transport
  or Pool authority, or unqualified durability refuses held before
  any claim, so the entrypoint still never claims without a fully
  composed handler. Live execution stays disabled unless the
  operator explicitly enables `single_route` with a composition
  object.
- Runtime pinning (AC-03-R1): before building the Relay client or
  composition, the entrypoint derives an immutable SHA-256
  fingerprint from the validated original config and passes only
  that fingerprint to the `single_route` run loop. The loop
  compares every config re-read — including the first, so a change
  between composition creation and loop start cannot become the
  pin — against the fingerprint before each `runOnce`. The
  fingerprint covers identity/route, `baseUrl`, token env-var
  references, timeout, `stateDir`, shadow scope/thresholds and the
  complete composition object (paths, registration, expected/local
  binding, provider session, node, Pool/native/durability
  declarations). The only live-editable controls are disabling the
  daemon and `shadow.intervalMs`; any other drift stops held
  `identity_changed` with no in-process rebind or new composition.
  Paths and token references are compared by hash only and are
  never logged.
- Network allowlist by mode, enforced in `RelayClient` before any
  token read or fetch: disabled calls nothing; shadow calls only
  `GET /health` and `GET /queue/shadow-summary`; single_route calls
  exactly the runner's endpoints (health, claim/renew/ack,
  admission, evidence). `GET /queue` is allowed in no mode; the old
  `queuePending` client method is removed. Redirects stay
  `redirect: "error"`.
- Shadow loop: one observation at a time, config re-read before
  every iteration (turning it off or switching mode stops at the
  next safe boundary; a mode switch never becomes a claiming
  runner), interval/backoff/jitter/consecutive-error limit and
  snapshot-staleness bound are numeric config with defaults
  (60 s / 300 s cap / 1 s jitter / 5 errors / 120 s). SIGINT/SIGTERM
  finish the current observation, then stop.
- Single-instance lock per registration (recipient fallback when a
  shadow config has no registration): exclusively created lock file
  in `stateDir` (default: the config file's directory), held for the
  process lifetime; a second process is refused with
  `daemon_already_running` before any network call. Logs are
  metadata-only JSON lines from an allowlist logger — no secret,
  payload, URL or filesystem path can be emitted.

## Consequences

- Shadow observation no longer mutates queue state, so a future
  Gate 2 proposal can be judged on observation evidence alone.
  Nothing here runs shadow for real: that still needs its own
  Owner approval, exact build/config and numeric stop thresholds.
- Known gaps, deliberately not claimed: native Windows service/task
  lifecycle, `LockFileEx`/ACL durability and stale-lock recovery
  after crash/power loss (workstream D — a leftover lock file fails
  closed for operator removal), a linked native Codex transport and
  external Pool client (workstream C seams fail closed until Gate 3
  qualification), and PostgreSQL no-mutation integration evidence
  for the summary endpoint (unit tests prove one sender-scoped
  SELECT and no handler mutation; authenticated HTTP+PostgreSQL
  coverage of sender scope, cross-tenant/recipient rejection,
  expired leases and exact auth/audit effects is still owed before
  Gate 2).

## Alternatives considered

- Keep shadow on `GET /queue` with attribution: rejected by R5 —
  it requeues expired leases, so observation would mutate the
  queue it claims only to watch.
- Admin aggregate endpoint for shadow: rejected — it would widen
  a coordinator agent token into cross-recipient authority.
- PID-liveness stale-lock reclaim: rejected for this slice — racy
  under PID reuse; fail-closed operator removal is safer until the
  native Windows lock lands.
