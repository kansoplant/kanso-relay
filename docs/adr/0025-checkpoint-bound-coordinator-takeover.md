# ADR-0025 — Checkpoint-bound Coordinator takeover

## Context

The wake adapter can rotate an unhealthy Pool-leased terminal while leaving its
predecessor alive. A work wake does not tell the new agent which checkpoint to
resume. Repository policy requires verification but did not enforce ordering.

## Decision

Keep takeover policy in the adapter and local helpers, outside Relay transport.
The canonical workspace has an ignored `.local/orca-coordinator/state.json`:
epoch, exact recipient/workspace/current and prior terminal, phase, checkpoint
metadata and explicit agent receipts. Never store tokens, message content or
checkpoint contents in packets.

Before replacement, fence the prior reader under the same exclusive lock held
by `relay-agent.mjs` across its receive/claim/ACK operation. The prior agent
settles commands/children, publishes the explicit checkpoint index and attests
quiescence. No new Pool lease or terminal before that receipt and a checkpoint
matching canonical clean main/HEAD and no older than 15 minutes. Unmanaged
sessions require explicit reconciliation and are never automatically messaged
or closed.

When a fenced predecessor has already disappeared and cannot attest, the
adapter may substitute a bounded confirmed-absence receipt. Orca must report
the exact recorded handle absent from the exact worktree terminal list at
least twice across a 330-second grace. The indexed checkpoint must name that
predecessor, match clean main/HEAD and be no older than 30 minutes. Reappearance
resets the proof. Unknown or malformed liveness evidence, corrupted absence
state, changed identity/checkpoint or expiry fail closed. This exception only
marks retirement ready; the replacement still performs the normal packet and
explicit resume handshake before any Relay work is delivered.

Bind each new terminal to an epoch immediately after creation. After existing
Pool/readiness/health gates, send a coordination-only bootstrap packet naming
initialization/takeover mode, exact current/prior handles, reason and checkpoint
path/digest/branch/HEAD. The new agent reads and verifies evidence, then submits
a resume receipt. Only after validation does the watcher promote the generation
and deliver a Relay work wake. TUI readiness or stored/held bootstrap mail is
not a takeover receipt. First initialization with no previous session may omit
a checkpoint; an existing index must validate.

Every existing-target send and held-mail confirmation checks active epoch and
handle, including registered legacy targets with auto-launch disabled. Health
and profile registration do not override coordinator fencing.

A pending live bootstrap may continue its original bound receipt after timeout
without a resend or new launch. Before activation only, independently confirmed
absence from the exact workspace terminal list permits bootstrap recovery under
the coordinator lock, provided identity/checkpoint still validate and no Relay
ambiguity is recorded. Issue a new epoch, invalidate the dead handle's delayed
receipts, preserve the retired predecessor/checkpoint, and cap recovery at three
attempts as well as the launch rotation budget. Never recover an active reader
on absence alone. Orphan Pool sessions still require expiry plus grace; live
or unknown handles and changed evidence require operator reconciliation.

Publish the explicit index with `coordinator-session.mjs checkpoint`; never
choose a file by filename ordering/mtime. Paths must resolve inside the ignored
canonical checkpoint directory. Changed content, wrong HEAD/terminal/epoch,
stale checkpoints, corrupt state or uncertain delivery fail closed. File/HEAD
validation records an agent attestation; it cannot prove comprehension.

Only the active terminal can use the inbound helper once protocol state exists.
The local lock serializes readers with fencing. Ambiguous claim/ACK failures
freeze the generation for reconciliation; crashed locks are not auto-deleted.
This is enforcement through the supported local helper, not server credential
revocation or a sandbox against arbitrary clients with shared credentials.

After promotion, close only the exact prior adapter-owned terminal with an
explicit quiescent receipt and a current idle observation, then verify removal.
Busy/blocked/unknown terminals stay open. The receipt must cover background
commands/children: TUI idle alone does not prove they ended. Retry cleanup on
later deliveries/lease renewals.

## Consequences

- Rotation can wait for quiescence. Quota/dead sessions, uncertain prior work,
  ambiguous claims or crashed locks require operator reconciliation unless the
  narrow predecessor-absence proof above succeeds; never fabricate a safe
  receipt or abruptly kill unfinished work.
- Before upgrading, reconcile legacy terminals and publish the current
  checkpoint. Code/template updates do not restart a live watcher or change
  auto-launch/fallback settings. Deployment and real acceptance need separate
  authorization, independent review and green CI.
- No Relay core/schema change; no exactly-once claim. Resume idempotently and
  reconcile uncertain effects. The packet identifies the exact artifact to read.

## Alternatives considered

- Prompt-only reminders cannot fence old helper calls or enforce acknowledgement.
- Newest-file discovery may select an unrelated task.
- Closing on PTY creation interrupts work and loses uncheckpointed progress.
- Server fencing/per-generation credentials is stronger against arbitrary
  clients but expands transport/auth scope; not introduced here.
