# Orca watcher — reusable local installation

This guide installs the KANSO Relay → Orca watcher on the Windows host
where Orca runs. The repository contains only reusable installer/template
files. Every machine and repository gets its own ignored `.local/` runtime
directory; no token, token value, live message content, PID, lease, terminal
handle, log, or machine-specific path is committed.

The watcher is wake-only. The woken agent claims, processes, and ACKs its
own Relay queue. Delivery remains at-least-once with idempotent processing.

## Files and security boundary

Committed, reusable files:

- `apps/orca-wake/scripts/install-windows.ps1`
- `apps/orca-wake/templates/windows/watcher.local.template.json`
- `apps/orca-wake/templates/windows/start-orca-watcher.ps1`
- `apps/orca-wake/templates/windows/register-orca-watcher-task.ps1`

Generated locally and ignored:

- `.local/orca-watcher.local.json` — exact workspace, recipient and secret
  **references**, never secret values;
- `.local/relay-watcher-{state,pid,session}.json` — wake, heartbeat,
  lease/session and bounded restart metadata;
- `.local/relay-watcher{,.error}.log` — metadata-only watcher logs;
- `.local/start-orca-watcher.ps1` and the local Scheduled Task helper;
- runtime Orca terminal handles, which can change after Orca restarts.

Store Relay/Pool tokens outside the repository in the OS secret store or a
permission-restricted file. If a local operational convention temporarily
uses `Private_Token/`, that entire directory is ignored and must never be
committed. The installer records only the file path. It never reads or logs
the token.

## Install

Prerequisites: Windows PowerShell, Node.js ≥ 20, Orca CLI, a checkout that
contains `apps/orca-wake`, and the exact Relay recipient handle.

From the repository root:

```powershell
& .\apps\orca-wake\scripts\install-windows.ps1 `
  -Workspace (Get-Location).Path `
  -RecipientHandle 'codex-coordinator-example' `
  -RelayTokenFile 'C:\secure\kanso-relay-token.txt' `
  -PoolTokenFile 'C:\secure\kanso-pool-token.txt'
```

The safe default keeps `AUTO_LAUNCH_ENABLED=false` and does not register or
start a Scheduled Task. Omit a token-file argument only when the supervising
environment injects `KANSO_RELAY_TOKEN` / `KANSO_POOL_TOKEN` from a secret
store. Never put a token value in the JSON file or command line.

Inspect `.local/orca-watcher.local.json`, then diagnose without starting a
continuous watcher:

```powershell
& .\.local\start-orca-watcher.ps1 -Mode Diagnose
& .\.local\start-orca-watcher.ps1 -Mode Probe
```

`Probe` exit `3` with an empty entry list is healthy. A non-zero diagnose
must be resolved before supervision is enabled.

Pool auto-launch and host deployment are separate operational approvals.
Only after approval, re-run the installer with `-EnableAutoLaunch -Force`,
then register supervision explicitly:

```powershell
& .\.local\register-orca-watcher-task.ps1 `
  -ConfigPath .\.local\orca-watcher.local.json `
  -TaskName 'KANSO Relay Orca Watcher'
```

The task starts at user logon, ignores duplicate instances, and retries an
unexpected exit at most five times with a one-minute interval. It never
changes Relay data and never enables the fallback automation. Start or stop
the task only under the applicable Owner/deployment approval.

## Health check

Use only the current agent's local files and Relay token. Do not inspect
server configuration, database rows, another agent's mailbox, or aggregate
queue statistics.

1. Confirm the Scheduled Task has one running instance.
2. Read `.local/relay-watcher.pid.json`; confirm its PID is live, its exact
   workspace/recipient match the config, and `heartbeatAt` is newer than
   `WAKE_HEARTBEAT_STALE_MS` (default 120 seconds).
3. Confirm `.local/relay-watcher-session.json` has at most one active owned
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

| Symptom | Check / action |
| --- | --- |
| `runtime_access_denied` | The sandbox cannot reach the local Orca runtime. Re-run the same read-only Orca command with approved runtime access; do not restart or run `orca open`. |
| `wake_unavailable` / zero target | Verify exact `ORCA_WORKSPACE`, recipient routing and Orca CLI availability. Never select a nearby workspace. |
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

To roll back, stop/unregister the Scheduled Task and restore the previous
repository revision. Relay entries remain durable and pending. Removing
`.local` is optional and loses only local wake/session metadata; preserve it
for incident evidence unless an operator explicitly approves deletion.
