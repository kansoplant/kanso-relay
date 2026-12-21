# KANSO Relay Orca watcher — operator guide

This directory belongs to one named watcher instance. Its controller terminal
is an operational process, not an agent work terminal.

## Normal operation

- Keep the Orca app running and leave the controller terminal open in the
  configured target workspace. It may stay in the background; do not type into
  it.
- The controller supplies the ephemeral `ORCA_TERMINAL_HANDLE` that authorizes
  the watcher to send Orca mail. Never copy, persist or fabricate that handle.
- Other unused test terminals in the same workspace may be closed after their
  work is verified complete. Keep the intended agent session open when testing
  delivery to an existing terminal.
- Relay remains authoritative. The controller and watcher only detect pending
  metadata and wake the agent; the agent claims, reads and ACKs its own queue.

## If the controller terminal is closed accidentally

The Scheduled Task supervisor detects the missing PID or stale heartbeat and
creates a replacement Orca-owned controller. Pending Relay entries are not
lost, but wake delivery is delayed while recovery runs. Each replacement
consumes one restart attempt. Five attempts inside 15 minutes stop the
supervisor for operator reconciliation, so do not repeatedly close the tab.

After a single recovery, confirm:

1. The instance's Scheduled Task is `Running`.
2. `relay-watcher-supervisor.log` contains a new `watcher-ready` event.
3. `relay-watcher.pid.json` names this instance, exact workspace and recipient,
   has a live PID, and has a heartbeat newer than 120 seconds.

## Intentional stop

Do not close only the controller: the supervisor will recreate it. In Windows
Task Scheduler, stop the exact `KANSO Relay Orca Watcher - <instance>` task
first, then close only the controller handle recorded by this instance. Never
close an unrelated agent or another instance's controller.

To resume, start that exact Scheduled Task and wait for `watcher-ready`. If the
restart limit was reached, inspect the metadata-only supervisor/error logs and
reconcile Orca, Relay and Pool health before starting it again.

## Safe acceptance order

1. Existing-terminal path: keep the controller and intended agent session;
   close only verified unused test terminals, then send one Relay test message.
2. Auto-launch path: keep the controller and Orca app, close the intended agent
   only after the first test passes, then send a second authorized test message.
3. Recovery path: close the controller once, verify a new controller reaches
   `watcher-ready`, and do not repeat the test inside the restart window.

Real Relay messages, Pool auto-launch, task installation/state changes and live
acceptance remain subject to the repository's Owner/deployment authorization.

# Coordinator checkpoint and takeover ? protocol v1

Ship the reviewed adapter/helper code and templates together. Updating source
does not authorize watcher restart, existing-terminal closure or changes to
auto-launch/fallback settings.

Before migration, reconcile duplicate/legacy terminals under Owner direction.
From the intended active canonical terminal, update the resumable checkpoint and
publish its explicit index after each required refresh:

```powershell
node scripts/coordinator-session.mjs checkpoint --file .local/orca-checkpoints/<task>.md
```

The index is `.local/orca-checkpoints/coordinator-current.json`; it records
path/digest/branch/HEAD and terminal identity. Never choose by newest filename,
invent ORCA_TERMINAL_HANDLE or put secrets/message contents in a checkpoint.

On a retirement request, stop receiving work, finish or safely settle all
commands/children, refresh/publish the checkpoint, then attest:

```powershell
node scripts/coordinator-session.mjs retire --epoch <request-epoch> --quiescent
```

Do not attest solely because the TUI is idle. Missing quota, a dead old process
or uncertain effects require operator reconciliation. An unmanaged prior session
must be reconciled explicitly; it is never automatically messaged or closed.

The new terminal reads `.local/orca-coordinator/<epoch>.json` and AGENTS.md,
reads the exact checkpoint and independently verifies its evidence/main/HEAD,
then submits:

```powershell
node scripts/coordinator-session.mjs resume --epoch <packet-epoch> --verified-head <verified-full-HEAD>
```

Do not claim Relay before the watcher validates that receipt and sends the work
wake. Initialization explicitly has no prior terminal; only that case may have
no checkpoint. Validation proves artifact/identity consistency, not comprehension.

The inbound helper rejects old/bootstrap sessions with coordinator_not_active
before network access. Overlapping readers/fencing return coordinator_busy;
allow the existing operation to finish. A crashed
`.local/orca-coordinator/mailbox.lock` or coordinator_recovery_required requires
reconciliation: establish no reader/request is live, reconcile the current
agent's uncertain Relay batch and work, then repair under separate authorization.
Never remove a live lock, self-elect a generation, use raw API fallback, or
inspect another agent's mailbox/token.

After promotion, only a retired adapter-owned idle terminal is closed. Busy,
blocked and unknown terminals stay open until safe; later deliveries/renewals
retry. Other tabs, unmanaged terminals and the watcher controller are excluded.

Tests use temporary files and stubbed Orca/Pool. Real Pool/watcher takeover,
mailbox fencing and retirement acceptance remain a separately authorized step.
