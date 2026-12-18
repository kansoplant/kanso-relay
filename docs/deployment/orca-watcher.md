# Orca watcher — reusable local installation

This guide installs the KANSO Relay → Orca watcher on the Windows host
where Orca runs. The repository contains only reusable installer/template
files. Every named instance gets its own ignored runtime directory beneath
the adapter checkout. One adapter checkout can supervise several exact Orca
workspaces, but each instance maps one Relay recipient to one workspace. No
token, token value, live message content, PID, lease, terminal handle, log,
or machine-specific path is committed.

The watcher is wake-only. The woken agent claims, processes, and ACKs its
own Relay queue. Delivery remains at-least-once with idempotent processing.

## Files and security boundary

Committed, reusable files:

- `apps/orca-wake/scripts/install-windows.ps1`
- `apps/orca-wake/templates/windows/watcher.local.template.json`
- `apps/orca-wake/templates/windows/start-orca-watcher.ps1`
- `apps/orca-wake/templates/windows/supervise-orca-watcher.ps1`
- `apps/orca-wake/templates/windows/register-orca-watcher-task.ps1`
- `apps/orca-wake/templates/windows/operator-guide.md`

Generated locally and ignored:

- `.local/orca-wake/<instance>/orca-watcher.local.json` — instance name,
  adapter/target workspaces, recipient and secret **references**, never
  secret values;
- `.local/orca-wake/<instance>/relay-watcher-{state,pid,session}.json` — wake, heartbeat,
  lease/session and bounded restart metadata;
- `.local/orca-wake/<instance>/relay-watcher{,.error}.log` — metadata-only watcher logs;
- named-instance copies of the runner, supervisor and Scheduled Task helper;
- `.local/orca-wake/<instance>/operator-guide.md` — the local human/agent
  operating notice copied from the reviewed template;
- runtime Orca terminal handles, which can change after Orca restarts.

Store Relay/Pool tokens outside the repository in the OS secret store or a
permission-restricted file. If a local operational convention temporarily
uses `Private_Token/`, that entire directory is ignored and must never be
committed. The installer records only the file path. It never reads or logs
the token.

## Install

Prerequisites: Windows PowerShell, Node.js ≥ 20, Orca CLI, this adapter
checkout, an exact target Orca workspace, and its exact Relay recipient
handle. Instance names use lowercase letters, digits and hyphens only.

From the repository root:

```powershell
& .\apps\orca-wake\scripts\install-windows.ps1 `
  -InstanceName 'kanso-relay' `
  -Workspace 'E:\PROJECT\Kanso_Relay' `
  -RecipientHandle 'codex-coordinator-example' `
  -RelayTokenFile 'C:\secure\kanso-relay-token.txt' `
  -PoolTokenFile 'C:\secure\kanso-pool-token.txt'
```

The safe default keeps `AUTO_LAUNCH_ENABLED=false` and does not register or
start a Scheduled Task. Omit a token-file argument only when the supervising
environment injects `KANSO_RELAY_TOKEN` / `KANSO_POOL_TOKEN` from a secret
store. Never put a token value in the JSON file or command line.

`-Workspace` is the target that Orca must wake; watcher code continues to
come from the checkout containing the installer. Inspect the generated
config, then diagnose without starting a continuous watcher:

```powershell
& .\.local\orca-wake\kanso-relay\start-orca-watcher.ps1 -Mode Diagnose
& .\.local\orca-wake\kanso-relay\start-orca-watcher.ps1 -Mode Probe
```

`Probe` exit `3` with an empty entry list is healthy. A non-zero diagnose
must be resolved before supervision is enabled.

Pool auto-launch and host deployment are separate operational approvals.
Only after approval, re-run the installer with `-EnableAutoLaunch -Force`,
then register supervision explicitly:

```powershell
& .\.local\orca-wake\kanso-relay\register-orca-watcher-task.ps1
```

The default task name is `KANSO Relay Orca Watcher - kanso-relay`. The task
starts a bounded local supervisor at user logon. The supervisor
creates one plain Orca controller terminal and runs the watcher inside it;
Orca supplies the ephemeral sender identity required by
`orca orchestration send`. The task never runs `node ... watch` headless and
never stores or fabricates `ORCA_TERMINAL_HANDLE`. The supervisor validates
PID, process-start identity, heartbeat, workspace and recipient, closes only
its exact recorded controller when recovery is required, and stops after five
restart attempts inside 15 minutes for operator reconciliation. It never
changes Relay data and never enables the fallback automation.
The controller command is quoted for Orca's configured Windows workspace
shell (including MSYS/Bash) before it starts PowerShell; no shell-specific
operator or machine path is copied into the reusable template.

## Controller terminal operator rules

The visible `KANSO Relay watcher controller [<instance>]` tab is expected. It
is not an agent work terminal: leave it open in the background and do not type
into it. It supplies the ephemeral sender identity that a headless Windows
process does not have.

Closing the controller once does not lose Relay work. The Scheduled Task
supervisor detects the missing watcher and creates a replacement controller;
wake delivery is delayed during recovery. The close consumes one bounded
restart attempt. Five attempts inside 15 minutes stop supervision for operator
reconciliation, so never close the tab repeatedly as routine cleanup.

For an intentional shutdown, stop the exact named Scheduled Task first and
then close only its recorded controller. Otherwise the supervisor will recreate
the tab. Keep the Orca app, controller and intended agent session open when
testing delivery to an existing terminal. For an auto-launch test, close the
intended agent only after that first path passes; keep the controller and Orca
app running. Each installed instance also contains `operator-guide.md` beside
its config and scripts with this recovery and acceptance checklist.

## Health check

Use only the current agent's local files and Relay token. Do not inspect
server configuration, database rows, another agent's mailbox, or aggregate
queue statistics.

1. Confirm the instance's Scheduled Task has one running supervisor and
   `.local/orca-wake/<instance>/relay-watcher-controller.json` names one connected plain-shell
   controller terminal in the exact workspace.
2. Read the instance's `relay-watcher.pid.json`; confirm its PID is live, its exact
   instance/workspace/recipient match the config, and `heartbeatAt` is newer than
   `WAKE_HEARTBEAT_STALE_MS` (default 120 seconds).
3. Confirm the instance's `relay-watcher-session.json` has at most one active owned
   lease and its `terminalRef` belongs to the exact workspace.
4. Run `Diagnose`; it must report Relay and Orca healthy without printing a
   token.
5. Review the metadata-only log for current `tick` events and
   `unavailable=false`. Message content must never appear.

## Live acceptance: two messages, one terminal

This probe sends real Relay work and requires separate Owner authorization.

1. Record watcher PID, heartbeat, session lease and the current exact Orca
   terminal handle.
2. Send acceptance message 1 to the configured recipient.
3. Verify one wake reaches the exact terminal; the agent claims, processes
   and ACKs; its pending queue returns to zero.
4. Send acceptance message 2 without closing the terminal.
5. Verify it reaches the same terminal handle and the same continuously
   renewed owned lease; claim/process/ACK completes and pending returns to
   zero.
6. Confirm each entry has one accepted wake, no duplicate processing, no
   second coordinator terminal, a fresh heartbeat, and no content/secret in
   logs. Report creation→wake and wake→ACK latency; do not invent a server
   ACK timestamp when the API does not provide one.

## Troubleshooting

Pool owns runtime profile eligibility. Before each new launch the watcher
checks Pool health and requests a lease; only explicit operator-configured
exclusions are sent. Failed profiles are reported to Pool, without retaining
a watcher-side failure blacklist. Pool may select the same profile again
after recovery. Existing backoff, rotation limits, lease reconciliation and
terminal readiness checks still apply. This does not detect terminals opened
outside Pool leases.

| Symptom | Check / action |
| --- | --- |
| `runtime_access_denied` | The sandbox cannot reach the local Orca runtime. Re-run the same read-only Orca command with approved runtime access; do not restart or run `orca open`. |
| `wake_unavailable` / zero target | Verify exact `ORCA_WORKSPACE`, recipient routing and Orca CLI availability. Never select a nearby workspace. |
| `Missing ORCA_TERMINAL_HANDLE` / `no_active_sender_terminal` | The watcher was started headless or outside its controller. Stop that process and let the installed supervisor recreate the Orca-owned controller; never hard-code another terminal's handle or pass `--from` as another pane. |
| Controller shell appears beside the agent | Expected. It supplies sender identity but is excluded from wake-target resolution. There must still be only one Pool-owned account terminal. |
| Controller returns after being closed | Expected recovery. Do not close it repeatedly; verify `watcher-ready` and a fresh heartbeat. Stop the exact Scheduled Task first for an intentional shutdown. |
| Ambiguous terminals | Fail closed. Reconcile the exact managed terminal; never guess or dual-send. |
| `recipient_delivery_held` | Delivery is not complete. Do not record cooldown or resend blindly; allow the watcher to re-check readiness. |
| Stale heartbeat or dead PID | Stop duplicate supervision, validate process identity, then perform an approved bounded restart. Five failed restarts in 15 minutes require operator reconciliation. |
| Pool `NO_ELIGIBLE_PROFILE`, `auth_required`, quota/usage limit | Repair Pool eligibility/auth outside Relay. Rotation is allowed only for adapter-owned leases and remains bounded. |
| Pending remains after wake | A wake receipt is not processing success. Inspect agent availability and no-progress metadata; Relay lease expiry/redelivery remains authoritative. |
| Duplicate terminal | Stop creating new sessions, preserve Relay entries, and reconcile the owned lease/terminal. Never kill an unrelated live terminal automatically. |
| Token appears in logs or Git | Stop, report, rotate the token, and audit history. Deleting the file alone is insufficient. |

## Update and rollback

To update, stop the approved supervisor, update the repository, re-run the
installer with `-Force`, run `Diagnose`, then restart supervision under the
same approval. Do not overwrite machine-specific token references without
review.

To add another workspace, choose a different instance name, recipient/token
reference and exact `-Workspace`. Never reuse an instance directory or task
name across recipients. Both tasks may run under the same Orca app; controller
state and recovery remain isolated by instance.

To roll back, stop/unregister the Scheduled Task and restore the previous
repository revision. Relay entries remain durable and pending. Removing
`.local` is optional and loses only local wake/session metadata; preserve it
for incident evidence unless an operator explicitly approves deletion.
