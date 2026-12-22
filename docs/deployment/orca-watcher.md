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
- `apps/orca-wake/scripts/install-coordinator.ps1`
- `apps/orca-wake/templates/windows/coordinator-handoff.md`
- `apps/orca-wake/templates/windows/coordinator-agents.md`
- `apps/orca-wake/templates/windows/relay-agent.local.template.json`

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
come from the checkout containing the installer. The installer also installs
the complete helper dependency closure into that target repository:
`scripts/{coordinator-session,relay-agent,relay-send}.mjs`,
`apps/orca-wake/src/{coordinator-store,coordinator-checkpoint}.mjs`,
`config/relay-agent.json`, an ignored `.local/relay-agent.local.json`,
`.local/coordinator-handoff.md`, and additive Coordinator rules in `AGENTS.md`.
Both repositories must ignore `.local/`. Existing identity/token references,
policy and unrelated AGENTS rules are preserved; different existing helper
code requires explicit `-Force` after review. Repeated installation does not
append duplicate rules. Review and commit target helper/rule changes through
that repository's normal PR process before using its canonical clean `main`.
Inspect the generated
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

## Register the agent token and initial checkpoint

Under separate Owner authorization, register the exact Relay recipient and its
DM with the approved sender using the normal Relay administration workflow.
Provision only that agent's token in a secret store or permission-restricted
file outside Git. The installer records `tokenFile` as an absolute reference
in the target's `.local/relay-agent.local.json`; the helper first uses
`KANSO_RELAY_TOKEN` if supplied by the agent's environment, then the configured
file. Watcher environment variables do not automatically reach a new agent
terminal. Verify the target local config names the exact registered recipient,
URL and token source; an existing local config is deliberately not overwritten.
Never copy a token value into a command, document, checkpoint or template.
`config/relay-agent.json` defaults to `muse-hanah` for inbound/outbound allowlists;
any change needs separate Owner approval. Do not test another agent's token.

From the intended Coordinator's real Orca terminal in the target clean `main`,
write a bounded initial checkpoint under `.local/orca-checkpoints/` and publish:

```powershell
node scripts/coordinator-session.mjs checkpoint --file .local/orca-checkpoints/initial.md
```

Record scope/prohibitions, worktree/branch/HEAD, verified evidence, open work
and one next step, plus task/Dispatch/Run and Relay message/thread IDs when
applicable. Keep message contents and secrets out. The explicit
`coordinator-current.json` index pins path/digest/HEAD and the real terminal
identity; never choose the newest filename or fabricate ORCA_TERMINAL_HANDLE.
Only first initialization with no prior session/index may omit the checkpoint.

## Protocol migration and recovery

Before an approved upgrade, stop the exact supervisor under that approval,
settle outstanding work/children, reconcile duplicate or legacy terminals and
publish the intended Coordinator's checkpoint. Install/review matching watcher,
helper and AGENTS versions together, preserve local token references, then
diagnose before the approved restart. Updating this repository alone is not a
deployment or permission to change auto-launch/fallback settings.

Existing targets with auto-launch disabled must still match an active
Coordinator generation; registration and TUI readiness cannot bypass a fenced,
bootstrapping or different active handle. Migration from a legacy session
requires explicit retirement/reconciliation, not deletion of generation state.

On retirement, stop receiving, settle work, refresh/publish the checkpoint and
run `node scripts/coordinator-session.mjs retire --epoch <epoch> --quiescent`.
The replacement reads its exact `.local/orca-coordinator/<epoch>.json` packet,
verifies the pinned checkpoint and clean main/HEAD independently, then runs
`node scripts/coordinator-session.mjs resume --epoch <epoch> --verified-head <HEAD>`.
It waits for the watcher to validate the receipt and deliver the Relay wake.

If a fenced predecessor cannot attest because its exact Orca terminal has
disappeared, the watcher may mark retirement ready only after the exact
worktree terminal list reports that handle absent at least twice across the
330-second grace. Its explicit checkpoint must name that predecessor, match
clean main/HEAD and be no older than 30 minutes. Reappearance resets the grace;
unknown/invalid terminal observations, malformed state, changed evidence or a
stale checkpoint fail closed. The replacement still completes the normal
packet verification and explicit `resume` before any Relay wake is delivered.

An expired pending bootstrap with a live bound handle keeps the original
packet and may still resume; the watcher never resends bootstrap mail or opens
a second terminal. A confirmed-dead bootstrap can recover before activation,
only with unchanged verified main/HEAD/checkpoint and no ambiguous Relay work.
Recovery issues a new epoch and exact binding, preserves the retired prior
checkpoint, and stops after three recoveries or the normal launch rotation
limit. Restart recovery also waits for an orphan Pool lease's TTL plus grace.
Live orphan leases require Pool/operator reconciliation; no token is recovered
from disk. Unknown liveness, changed/stale checkpoints, active dead readers,
uncertain claim/ACKs, corrupt state and crashed locks fail closed. Establish
that no request/reader/work is live and reconcile this agent's effects under
separate authorization; never delete a live lock/state or bypass the inbound
helper with raw requests. See the installed `coordinator-handoff.md` for details.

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

## Pending work, waiting and proactive inbox checks

A pending entry, an old wake or an idle terminal does not prove an agent is
stuck: it may be waiting for Hanah, a child, a long command or an external
service. Pending-age and delivery-age timeouts are advisory only. They never
fence/retire a Coordinator, release its Pool lease, or launch a replacement.
The watcher already probes pending metadata on each tick. After an observed
idle grace (default five minutes) it logs attention and can remind the same
healthy terminal under the existing cooldown. It preserves the first wake
timestamp across retries. An active `working`/`started` turn is not timed out
for pending mail. Mail stored as held in Orca is not resent: it is rechecked
and raises attention once after the bound while retaining the terminal/lease.
Only positive failure evidence, such as verified exit, quota exhaustion or a
blocked action, may enter the existing safe handoff/reconciliation flow.
Unknown identity/status/Pool health still fails closed; age does not convert
unknown evidence into permission to rotate or deliver. Pending (including
pre-bootstrap), held and direct delivery all re-evaluate terminal and Pool
health before confirming delivery. A blocked terminal or Pool auth_required
result follows the same guarded rotate/handoff flow; it is not an indefinite
external wait. Recheck the bound Coordinator epoch after asynchronous Pool
observations, before either handoff or delivery confirmation.

An active Coordinator can proactively check its own queue at safe boundaries
with the installed helper:

```powershell
node scripts/relay-agent.mjs --check
```

This validates the complete pending snapshot and sender allowlist, then
returns count and entry/message IDs only. It never claims or ACKs, never
prints token/content, and retains the exclusive mailbox and active-generation
checks. A fenced, bootstrapping or wrong terminal is rejected before network
access. An empty queue returns idle. An incomplete snapshot or unauthorized
sender stops the check rather than silently ignoring work.

When waiting for long external work, use bounded waits and check between
waits (for example every 60 seconds), after long commands, and before ending
a turn. If entries are pending, reconcile their IDs and use the authorized
inbound workflow at a safe boundary; do not run overlapping readers or treat
receipt as task completion. Do not enable a new background reader/automation,
claim another agent's queue, bypass fencing, or interrupt unsafe work just to
check. The check mode does not change the existing receive/ACK lifecycle.
For existing installations, deploy the matching helper and review/update the
Coordinator waiting instructions together; additive installer rules do not
silently replace an existing AGENTS protocol block.

This source change does not un-fence a retired generation, repair Pool
ownership, deploy code, restart supervision or change fallback settings.
Those remain separate reconciliation/deployment operations (ADR-0026).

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

### Restart recovery diagnostics (ADR-0027)

Watcher readiness proves only the controller/heartbeat path. Verify actual
agent bootstrap, explicit resume and Relay wake before reporting processing
restored. Failure events now include an allowlisted `code` and, when present,
`action`/`pending`; raw provider/error bodies are never logged.

| Code / situation | Expected behavior |
| --- | --- |
| Missing old OS PID on startup | Identity observation returns no identity without stderr escaping; stale PID cleanup and first-start recovery continue. |
| `reconcile_required` | Wait for the orphan session's recorded lease expiry plus 30 seconds. |
| `orphan_lease_live` / `orphan_lease_conflict` | Pool still reports a lease; do not acquire another or alter its owner. Reconcile only this adapter's recorded profile. |
| `orphan_lease_unknown` / Pool observation error | Keep the saved mapping and retry observation. Expiry on disk is insufficient. |
| `orphan_terminal_live` | Watcher lost its in-memory lease token while the Coordinator survived. Preserve the terminal; supported Pool/operator reconciliation is required. No automatic adoption or duplicate launch. |
| `coordinator_session_missing` | An active Coordinator exists without saved lease/terminal evidence. Explicit reconciliation is required. |
| Dead active Coordinator with verified checkpoint | Fence the recorded handle, confirm its absence at least twice over 330 seconds, then bootstrap one replacement and require its resume receipt before work delivery. |
| `checkpoint_stale` / missing/changed identity or checkpoint | Stop at evidence verification. Never refresh a timestamp or synthesize a retirement/resume receipt to unblock it. |
| `launch_reconcile_required` | A launch is concurrent or has uncertain effects. Preserve `.local/orca-coordinator/launch.lock` and `launch-uncertain.json` when present; inspect exact terminal/Pool/request effects before any operator repair. |
| `session_state_invalid` | Preserve the original corrupt session file. It is not a fresh install. |
| `pool_release_unconfirmed` | Keep the dead terminal's session mapping until release or expiry plus Pool settlement can be confirmed. |

Graceful watcher shutdown retains nonsecret session mapping for the next
startup. `launch-attempt.json` records the acquire request ID and confirmed
lease/profile/terminal stages for exact-effect reconciliation; it contains no
lease token. Neither this table nor the code authorizes deleting state/locks,
reading another agent's Relay data, changing Pool eligibility, or enabling
fallback/auto-launch. Existing busy/held mail, quota/auth, registration grace,
backoff and rotation-budget behavior remains covered by the watcher tests.

To update, stop the approved supervisor, update the repository, re-run the
installer with `-Force`, run `Diagnose`, then restart supervision under the
same approval. Do not overwrite machine-specific token references without
review.

To add another workspace, choose a different instance name, recipient/token
reference and exact `-Workspace`. Never reuse an instance directory or task
name across recipients. Both tasks may run under the same Orca app; controller
state and recovery remain isolated by instance.

To roll back, stop/unregister the Scheduled Task and restore the previous
repository revision. Relay entries remain durable and pending. The ignored
`.local` directory includes authoritative Coordinator generation, fencing and checkpoint
evidence as well as wake/session metadata. Preserve it across rollback;
deletion can remove the inbound guard and is not routine cleanup. Repair or
remove it only after explicit reconciliation and separate Owner authorization.
