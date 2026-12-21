# Coordinator checkpoint and takeover — protocol v1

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

Every existing-target delivery, including auto-launch-off legacy targets and
held-mail confirmation, requires the active matching epoch/handle. A known
profile is not a session receipt. Missing/corrupt/fenced/bootstrap state fails
closed; do not switch off auto-launch to bypass fencing.

A fenced predecessor that disappeared before it could attest retirement is not
treated as quiescent immediately. The exact worktree terminal list must report
its recorded handle absent at least twice across the 330-second grace, while
its indexed checkpoint still names that terminal, matches clean main/HEAD and
is no older than 30 minutes. Reappearance resets the proof. Unknown liveness,
malformed observations or stale/changed evidence fail closed. A replacement
still verifies the packet and explicitly resumes before Relay work delivery.

A live bootstrap keeps its original packet after the pending timeout; it can
still submit the exact bound resume receipt without another send or launch.
A bootstrap confirmed absent from the exact workspace terminal list can be
recovered only before activation/work delivery, with clean unchanged main/HEAD
and the original valid checkpoint. Recovery fences delayed receipts with a new
epoch and preserves the retired predecessor; it is capped at three attempts
and the existing launch rotation limit. Unknown liveness, changed evidence,
active generations or ambiguous Relay effects require operator reconciliation.
An expired orphan Pool lease additionally waits for TTL plus grace; a live
orphan terminal retains its binding and requires Pool/operator reconciliation.
