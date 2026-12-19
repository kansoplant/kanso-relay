# ADR-0021: Orca Wake account-aware terminal launcher via Kanso Pool

- Status: Proposed (2026-12-12, branch `spike/orca-wake-pool-launcher`,
  not merged; real Windows/Pool acceptance by Codex after push)
- Deciders: Owner anh Trần (scope confirmed 2026-12-12), Hanah
  (coordination), Codex coordinator (packet + independent review)
- Related: `apps/orca-wake/CONTRACT.md`; Orca wake adapter spike
  acceptance 2026-12-12 (base `review/orca-wake-remediation` a3ebcc0,
  merged as f4a7d78). ADR-0019/0020 are reserved by local Owner drafts.

## Context

The Orca wake adapter (v0.1) wakes an already-running Orca terminal
when its KANSO Relay mailbox has pending work. If no terminal is
running, the wake is unavailable and the entry stays pending until a
human starts the agent. Kanso Pool Account is a separate local service
(loopback, authenticated leases over account profiles `tkN`) that owns
quota/profile/lease state; Account Cockpit is only its UI.

## Decision

Extend the existing Orca Wake app into an account-aware terminal
launcher. No second app. Boundaries:

- KANSO Relay core is unchanged: no API/DB/queue/schema change, no
  quota/task/account logic in Relay. The adapter stays wake-only
  toward Relay — it never claims or ACKs; the woken agent does.
- Kanso Pool remains the owner of quota/profile/lease. The adapter is
  a lease consumer only; it never reads provider credentials,
  `auth.json`, `CODEX_HOME`, email or account IDs, and never calls
  9Router/CLIAPI.
- Fast path first: exactly one valid terminal in the exact workspace
  receives the existing orchestration wake and Pool is not called, so
  Pool/Cockpit downtime cannot break wake delivery. Ambiguous
  terminals fail closed (no launch, no guess).
- Auto-launch is opt-in (`AUTO_LAUNCH_ENABLED=false` default). Only
  with no terminal and auto-launch on: Pool health, acquire lease
  (stable consumerId, UUID requestId, purpose `relay-wake`, excluded
  profiles, bounded TTL), validate `profile` against
  `^tk[1-9][0-9]*$` with `launcherProfile` a matching positive
  integer, create a shell terminal in the exact worktree via native
  `orca.exe terminal create`, send command `codex-tk N` built only
  from the trusted launcher config and the validated integer (without
  waiting for TUI-idle on the plain shell),
  activate the lease with a bounded terminalRef, wait for the
  terminal to report tui-idle/agent-ready, deliver the normal
  orchestration wake to the new handle (never type into the TUI),
  then renew per `renewAfterSeconds` while the terminal is owned.
  The launch command is exactly
  `codex-tk N -c check_for_update_on_startup=false`: automated
  terminals disable the startup update prompt because updates are
  centrally managed, the override is fixed trusted text that no
  caller/API/config input can alter, and the adapter never
  auto-answers an update menu.
- Failures (Pool unreachable, no eligible profile, create/activate/
  wake failure) report bounded codes to Pool (`terminal_launch_failed`
  etc.), never record a wake success, and leave the Relay entry
  pending with backoff. Profile `quota_exhausted`/`auth_required`
  after authenticated refresh is reported to Pool for eligibility; a replacement
  opens only after the old terminal is determined exited/quiesced.
  Rotation is bounded (default 3 per 15 minutes per workspace), then
  auto-launch stops with a diagnostic — no unbounded loop.
- The lease token is memory-only. Persisted session state is
  non-secret (leaseId/profile/terminalRef/timestamps/rotation
  counters). Graceful shutdown releases with `adapter_shutdown`. A
  restart that finds a session record without the token enters
  reconcile-required and must not acquire a duplicate terminal; the
  record clears only after the orphan lease TTL plus grace. Secret
  persistence (Windows Credential Manager/DPAPI or owner-only file
  outside the repo) is explicitly out of the MVP.
- Startup registration grace: a just-created handle may not appear
  in `worktree ps` immediately (real E2E launched tk3/tk6/tk16 in
  sequence when absence was misread as exit). Absence is
  unknown/not-yet-registered inside a bounded 30s grace from
  terminal create. After prior presence or grace expiry, scoped
  `terminal list` must corroborate that the handle is gone before
  exit is classified; a live handle remains pending without rotation.
  When `worktree ps` omits an otherwise live workspace/handle, use
  `terminal wait --for tui-idle` as the readiness fallback; a running
  but unsatisfied TUI is blocked and never receives typed input.
  Inside grace: no lease fail, no rotation, no replacement.
- Trust menus: a trust agentWait reason (if Orca exposes one) is
  blocked, never auto-answered and never auto-trusted. Codex Homes
  must pre-provision trust for the configured repo, or Pool must
  mark the profile ineligible.
- The adapter never closes/kills an unverified terminal and never
  switches Orca UI focus. Fallback automation stays disabled.
  Delivery remains at-least-once with idempotent processing; no
  exactly-once claim anywhere.

## Consequences

- A pending Relay entry can start its agent terminal unattended when
  the Owner enables auto-launch, bounded by Pool leases and the
  rotation budget.
- New failure surface is contained in `apps/orca-wake` (pool-client,
  terminal-launcher, session-supervisor, session-state) with stub
  tests; real acceptance (fast path without Pool, no-terminal launch,
  claim/ACK by the woken agent, lease cleanup) runs on the Windows
  host against the live Pool before any merge decision.
- Pool API field names are consumed tolerantly (camelCase/snake_case)
  but the exact contract must be confirmed during that acceptance;
  adjustments stay inside `pool-client.mjs`.

## Alternatives considered

- Second launcher app: rejected — duplicates probe/state/config and
  splits wake ownership.
- Relay core account/quota logic: rejected — Relay is communication
  infrastructure only.
- Persisting the lease token for seamless restart: rejected for MVP —
  reconcile-required is safer than a new secret store without a
  threat model.
- Typing the wake prompt into the terminal TUI: rejected — the
  orchestration inbox is the verified delivery surface.

## Rework round 1 (Codex review, 2026-12-12)

Pool wire contract corrected: health `GET /api/v1/health`; lease
mutations carry UUID `requestId` + `leaseToken`; release `outcome`
and fail `failureCode` use Pool enums (`auth_required` maps to
`auth_failed`); HTTP 409 `NO_ELIGIBLE_PROFILE` is parsed by allowlist
only; supervision refreshes (`POST /api/v1/refresh`) and inspects the
leased profile (`GET /api/v1/profiles/:profile`) before renew, failing
quota/auth profiles with a valid code behind the replacement guard.
Lint is a Node script so it exits 0 on Windows cmd.exe and Linux.

## Rework round 2 (real E2E finding, 2026-12-12)

Real E2E: Pool auth/acquire/activate/renew and Orca terminal create
succeeded and the adapter logged `auto-launch-wake-sent`, but Codex
stopped at the interactive "Update available" menu; Orca marked the
terminal action-required, orchestration delivery was held
(`recipient_delivery_held`), and the agent never claimed. The
adapter wrongly treated stored/held mail as wake success. Fixes:
the fixed `check_for_update_on_startup=false` launch override above;
a readiness gate that waits for a ready state in the real
`orca worktree ps --agent-wait --json` envelope (exact-worktree
scoped, agents[].address matched to the launched handle, blocked
only from agents[].agentWait agent-update-prompt/action-required,
fail closed on ambiguity or a missing handle; live-probe correction:
programStatus is an object {state, observedAt}, and state 'done'
counts as ready only with hasLivePty=true and no agentWait, dead or
missing PTY failing closed) before sending
to a newly launched terminal; held receipts classified as not
delivered, recording no Relay wake cooldown, with the lease kept
renewing and later ticks re-checking terminal status without
duplicate mail until a ready/started state proves delivery
(bounded pending window, then a bounded lease failure).

## Final P1 health-gate clarification (2026-12-13)

Automatic delivery and rotation are restricted to terminals created
by this adapter under an in-memory lease whose profile status has just
been read authoritatively from Pool. A known legacy handle/profile is
routing metadata only: it always fails closed to operator
reconciliation and never becomes available from a synthesized status.
Before each send, one watcher-health snapshot must validate a live
process, fresh heartbeat, exact workspace, exact recipient, and a
process identity independently held by the running watcher. Comparing
only the PID record with the current PID is not health evidence.
