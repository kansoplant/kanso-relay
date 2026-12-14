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
