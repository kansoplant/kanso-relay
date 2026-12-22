# ADR-0027 — Watcher restart and orphan-session reconciliation

## Context

A watcher restart loses its in-memory Pool lease token. Its saved session may
refer to a live active Coordinator, a dead active Coordinator, or an unfinished
bootstrap. Routing every expired orphan through bootstrap recovery rejects
active Coordinators indefinitely. Renew failures also used to skip terminal
exit detection. Generic wake-unavailable logs concealed these distinctions.

## Decision

Keep lease tokens in memory and reuse ADR-0025 fencing/retirement and explicit
resume gates. Do not expand bootstrap recovery to accept active readers.

For a saved orphan, first wait for its recorded expiry plus 30 seconds, then
query Pool health and only that session's profile. A live/mismatched lease,
unknown profile or failed observation blocks recovery; disk expiry alone is
not proof of settlement. No API is invented to restore or steal a lease token.

Restart recovery reads the authoritative Coordinator state before choosing a
predecessor. A dead active reader requires a matching indexed checkpoint,
including its terminal, epoch, content digest, clean main/HEAD and a maximum
age of 30 minutes. Then fence that exact reader and run the existing retirement
protocol: at least two exact-workspace absence observations spanning 330
seconds, reset on reappearance, followed by checkpoint verification and an
explicit replacement resume receipt. The initially observed epoch is checked
again under the mailbox lock. An unrelated open terminal never replaces the
recorded predecessor. No Relay work is delivered during this process.

A live orphan reader, a missing active-session mapping, ambiguous claim/ACK,
corrupt state or crashed mailbox lock requires operator reconciliation.
Bootstrap/verified generations retain their existing bounded recovery, exact
binding and no-resend behavior. No-work pending snapshots do not launch agents.

Serialize renew and delivery within one supervisor. Observe terminal exit
independently of whether renew succeeds; while retirement is pending continue
attempting renewal of the same lease. Retain session evidence until release is
confirmed, or expiry plus a fresh Pool observation proves settlement for the
dead terminal. Once terminal exit and retirement readiness are confirmed, that
exact lease enters settlement only: retry release/expiry observation without
renewing it or advancing its expiry, even if later liveness is unknown.
Shutdown retains nonsecret lease/terminal evidence on both
successful and failed release. Persisted session corruption remains blocked
across restarts rather than being mistaken for a fresh install.

Use a separate exclusive launch-admission lock across reconciliation, acquire,
terminal creation, activation and bootstrap submission. It does not hold the
mailbox lock during agent resume. A crash leaves the launch lock as evidence;
uncertain acquire/create/activate outcomes write a nonsecret uncertainty marker
before permitting another attempt. A bounded `launch-attempt.json` records the
request ID before acquisition, then the returned lease/profile and exact
terminal handle as each stage is confirmed; it never stores the lease token.
Concurrent or uncertain launches fail closed
until explicitly reconciled. Never automatically remove these artifacts or
close an arbitrary terminal. Definite no-eligible/auth rejections and health
outages before acquisition preserve normal retry/backoff.

Wake failure logs retain only allowlisted reason/action fields and pending
state, alongside existing message IDs. Arbitrary error text and caller-supplied
codes are discarded. OS identity subprocess stderr is piped internally so a
normally missing PID cannot terminate the Windows PowerShell Stop runner.

## Consequences

- Healthy bounded dead-reader recovery can progress after a watcher restart;
  live orphan ownership and uncertain external effects remain explicit stops.
- Stale/missing checkpoints still prevent automatic replacement. This change
  does not manufacture evidence, prove child quiescence or replay prior work.
- A live orphan cannot resume automatic wake delivery until its Pool ownership
  is reconciled through a supported operator flow; there is no token recovery
  contract in the current Pool client.
- Operators must verify exact terminal/Pool/request effects before repairing a
  launch lock, uncertainty marker or corrupt session. No blind deletion recipe
  is provided. Preserve epoch/checkpoint and existing rotation budgets.
- Updating source does not deploy/restart supervision or change auto-launch,
  fallback, allowlists or Relay transport. Review and live rollout remain separate.

## Alternatives considered

- Delete expired state and launch again: may duplicate a live reader or account.
- Permit active state in bootstrap recovery: bypasses retirement and uncertain
  work reconciliation.
- Persist lease tokens or fabricate an adopt API: violates the existing secret
  boundary or assumes unsupported Pool behavior.
- Retry uncertain create/activate blindly: can leave a live untracked terminal.
- Treat every restart as fatal: safe but unnecessarily blocks verified
  dead-reader retirement and existing bootstrap recovery.
