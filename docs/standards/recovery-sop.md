# Recovery SOP (draft)

Status: **DRAFT** — extracted from KANSO Relay's recovery work
(M3/M5 + WAKE-REUSE-2026-12-08, main `fbe5b44`, 2026-12-08). Covers
backup, restore, restart recovery, VM replacement, and the fallback
gap. Every procedure states **how** to run it and **how to verify**
it worked. Anything marked "plan only / not run" is not a verified
procedure — it is a procedure waiting for its first run.

## 1. Scope

Applies to any project with a database, a queue, and a worker-wake
mechanism. Covers: backups and rotation, restore verification,
process restart, hook/harness failure, VM replacement, and the
no-fallback case. It does not cover production incident response
(pager, comms) — that needs a separate runbook once production
exists.

## 2. Principles

- **RS-0 — Data survives in the database, not in process memory.**
  **Layer: [Shared]** — general durability principle; the
  PostgreSQL/outbox instance is Relay's.
  Queue entries, leases, and processed-event records live in
  PostgreSQL. A hook, worker, or API process may die; pending work
  must survive it. Any design that keeps the only copy of pending
  work in a process, a local file, or hook memory is a defect.
  (Source: specification FR-W5; strategy.md §8 — outbox + recovery
  e2e.)

## 3. Backup and restore

### RS-1 — Back up with `pg_dump`; rotate to the longest TTL; verify restore, not just the dump

**Layer: [Shared]** — general backup discipline (dump, rotate to the
longest TTL, verify restore not just the dump); the 7-day TTL and the
script name are Relay's.

- **How.**
  - Backup: `pg_dump` of the project database (KANSO Relay:
    `scripts/backup-rotate.sh`, with `--dry-run` mode).
  - Retention: keep backups at most as long as the longest message
    TTL (KANSO Relay: 7 days — equals the longest message TTL;
    `BACKUP_RETENTION_DAYS=7`). Rotate automatically; a rotation
    constant that no job uses is not rotation.
  - Restore verification: restore the dump into a scratch database
    and check row counts / queue state — a dump file that has never
    been restored is not a backup.
- **Verify.** After a restore: pending count before == pending
  count after; a redelivery returns exactly the same message IDs,
  0 lost, 0 extra.
- **Source.** KANSO Relay specification §6.2 (backup snapshot max
  7 days); `docs/recovery/backup-restore.md`; M5 follow-up:
  backup-rotate 21/21 tests pass, but the rotation job was only
  "PARTIAL" at M5 — the constant existed, no job used it — and the
  fix (script + tests) came in the follow-up. Post-MVP (2026-12-08,
  commit `980cb22`): rotation was run for real on a trial directory
  of real `pg_dump` output (scratch data only) — dry-run listed
  exactly the 2 expired files, the real run deleted exactly those 2
  and kept the 7-day boundary file — and the restore drill restored
  the dump into a fresh scratch DB (all 10 table counts identical),
  booted the API against it (`/health` ok, queueDepth 7), claimed
  all 5 restored messages with decrypted text identical to the
  originals, ack 5/5. Production backup schedule is still open
  (Owner follow-up item #5).

### RS-2 — Recovery is verified by killing the real process, not by reading the code

**Layer: [Shared]** — general recovery-verification discipline (kill the
real process); the 300 s lease and the SIGKILL scenarios are Relay's.

- **How.** The recovery test spawns the real built API as a child
  process, SIGKILLs it with pending messages, restarts it, and
  claims/acks through the restarted process. For lease expiry,
  either wait out the real lease (KANSO Relay: 300 s, opt-in
  `M3_A7_REAL_WAIT=1`) or backdate the lease in the DB — and record
  which one was used, because the backdated run proves the
  mechanism, not the real wait.
- **Verify.** Pending before == pending after; redelivery returns
  the same message IDs with `attempt_count` incremented;
  `processed_events` gains exactly one row per message (one
  effect, not zero, not two).
- **Source.** KANSO Relay strategy.md §8 (A10: SIGKILL + restart,
  3 pending before/after, 0 lost); M5 Worker C scenario S5
  (kill -9 mid-claim, real 305 s wait, same 2 IDs redelivered,
  exactly 1 effect each); scenario S6 (PostgreSQL restart
  mid-processing, same batch ID, ack clean, queue empty).

## 4. Restart and hook recovery

### RS-3 — API restart: the hook must survive the outage and resume without intervention

**Layer: [Relay]** — the rule as written is about the KANSO Relay hook
surviving an API outage. The generalisable lesson (a poller/watcher
must degrade gracefully and resume without intervention) is [Shared].

- **How.** While the API is down, the hook polls and logs
  "relay unreachable" without emitting a wake/silent decision and
  without crashing. When the API returns (health OK), the next
  poll works normally. No re-registration, no manual step.
- **Verify.** Record: downtime duration, number of failed polls,
  time from API-healthy to first successful poll, and one
  end-to-end message after restart (send → worker-start latency).
- **Source.** KANSO Relay `reuse-measurements.md` §9: API stopped
  42 s, 3 hook polls logged `kanso_relay_relay_unreachable`,
  no crash, automatic resumption; post-restart message delivered
  in 6 202 ms. Hook definition, wrapper, and state all live in
  home storage and survived a disable → enable cycle.

### RS-4 — Seen-but-no-worker recovery: the dedup TTL must be shorter than the lease

**Layer: [Relay]** — the rule as written is the KANSO Relay seen/lease
mechanism (240 s seen TTL < 300 s lease, ADR-0011/ADR-0014). The
generalisable lesson (a claim must expire and re-deliver when no worker
runs; the dedup window must be shorter than the claim window) is
[Shared].

- **How.** If a wake is emitted but no worker ever runs (hook
  disabled, harness down, manual run with no reader), the claim
  must expire and the message must be re-delivered. This works
  only if the local "seen" dedup TTL is **shorter** than the server
  lease (KANSO Relay: seen TTL 240 s < lease 300 s) and the server
  requeues expired leases (with a small backoff — 10 s) so the
  next poll can re-claim.
- **Verify.** Simulate it end to end: disable the hook, send one
  message, run the hook manually so it claims + records seen but
  no worker spawns, re-enable, and watch the timeline — the
  message must be re-claimed and acked with exactly one processing
  effect. Record the full timeline (poll timestamps, status
  transitions, seen expiry, re-claim, worker start, ack).
- **Source.** KANSO Relay `reuse-measurements.md` §7: exactly this
  simulation, recovered in ~5.25 min (dominated by the 300 s lease
  wait, as designed), 1 effect, 0 lost, no code change needed.
  ADR-0011 §2 (240 s seen TTL) + ADR-0014 (flock scope correction).

### RS-5 — VM replacement: plan first, drill on a real new host, Owner approval before the drill

**Layer: [Shared]** — general disaster-recovery discipline (plan first,
simulate, then drill on a real new host); the bootstrap script and the
Owner-approval step are Relay's.

- **How.**
  1. Write the drill plan **before** running it
     (`docs/recovery/vm-replacement-drill-plan.md` style): what is
     simulated, what is restored (DB from `pg_dump`, master key,
     hook definition/wrapper/state), what is measured (pending
     before/after, redelivery IDs, time to resume).
  2. Run a **simulation** first (remove the toolchain from PATH,
     stop the database, delete `node_modules`, then run the
     bootstrap script) and record exit code + timings.
  3. Run the **real drill** only after the Owner approves the plan:
     provision a fresh host, restore the DB from backup, restore
     the master key, verify queue + redelivery end to end.
  4. A simulation PASS is recorded as "PASS (simulation)" — never
     as a closed recovery criterion.
- **Verify.** Simulation: bootstrap exit 0; pending before ==
  pending after; redelivery returns exactly the same IDs.
  Real drill: same checks on the new host, plus a post-restore
  end-to-end message.
- **Source.** KANSO Relay acceptance record M-3: simulation
  (pnpm removed from PATH, PostgreSQL stopped, `node_modules`
  removed → `scripts/bootstrap-dev.sh` exit 0 in ~11 s; pending
  3 == 3, same 3 IDs, 0 lost) — **PASS (simulation), real new host
  NOT VERIFIED**. The drill plan exists (180 lines) but has not
  been run; it needs a separate Owner approval. Owner follow-up
  item #2 after MVP acceptance. The bootstrap script itself
  (one command restores pnpm/PostgreSQL/DBs after a runtime
  restart) was added in M4 — commit `fa35a36` fixed its lockfile
  drift and EPERM handling. Post-MVP drill preparation
  (`scripts/drill-prep-verify.sh`, 2026-12-08): 17/17 checks PASS —
  seeds 3 simulated pending messages, proves a trial `pg_dump`
  restorable into a scratch DB, re-runs the M5 S3 environment-loss
  simulation with the queue intact and exact-ID redelivery. The
  real-VM drill itself has still NOT run.

## 5. The fallback gap — what to do when there is no fallback

### RS-6 — If no working fallback exists, say so; do not describe a fallback that was never built or cannot work

**Layer: [Relay]** — the audit method below is general; the fallback
it describes is KANSO Relay's harness-specific design (ADR-0016).

- **How.** Audit the fallback claim against reality:
  - Was the fallback ever registered/created (cron, timer,
    second watcher)? If not, it does not exist.
  - **Could** it work if it existed? A cron running a poll script
    that only prints a wake line to a shell no harness reads
    cannot wake a worker — that is not a fallback, it is a log
    line. A real fallback must do the worker's own job for the
    claimed batch (read via MCP inbox, ack via REST) or trigger
    the real wake path.
  - While no fallback exists, the failure mode is: detection stops,
    latency is unbounded until the hook is restored, messages stay
    safe in the database. Record that plainly, with the
    consequence, and put building the fallback on the follow-up
    list with its own Owner decision.
- **Design constraints for the future fallback** (from the Owner's
  follow-up item #3): it must not burn quota when the inbox is
  empty, must not create loops, and must not process duplicates.
- **Verify.** The acceptance record has a "Fallback" section
  (previously "Fallback — still NONE") until a fallback is built,
  tested, **and** proven by a live drill — disabling the primary
  path and watching the fallback deliver a message. The unit-test
  proof (`fallback.test.sh`, 52 checks) is necessary but not
  sufficient for closing this item.
- **KANSO Relay state, post-MVP (ADR-0016, main `83bdfbd`) — a
  fallback now exists, but is not yet activated.** The fallback is
  a second harness-polled hook definition
  (`kanso-relay-fallback-hook`, 60 s poll, starts DISABLED) that
  runs the same `hook.sh` in fallback mode (`HOOK_FALLBACK_MODE=1`)
  with a staleness gate (`HOOK_STALE_AFTER_SECONDS`, default 60 s):
  it acts only when the oldest pending entry is older than the
  threshold, so while the primary hook is healthy it stays silent
  and costs zero quota. Verified by `apps/hook/fallback.test.sh`
  (52 checks, stub relay, simulated data): no wake on fresh work,
  no double wake after the primary claimed, exactly 5 fallback
  wakes for one never-acked message then silence after the
  server's 5-attempt dead-letter. The cron-worker proposal from
  ADR-0014 §3 was REJECTED in ADR-0016 (a 60 s Muse cron is one
  agent turn per tick — 1,440/day — violating the Owner's first
  priority). Still open: installing/enabling the definition
  (Owner decision, follow-up item #3) and a live fallback drill.
  Harness-down remains uncovered: nothing outside the harness can
  spawn a worker.
- **Source.** KANSO Relay: ADR-0011 §3 specified a 60 s cron
  fallback; ADR-0014 proved it was never registered and could not
  have worked anyway (`docs/deployment/hook.md` §5). Acceptance
  record §4: "no real fallback exists … the 60 s cron fallback
  from ADR-0011 was never implemented and cannot wake a worker".
  `reuse-measurements.md` §11: "Fallback — still NONE (unchanged)".
  All three statements were true at M5/WAKE-REUSE and are
  superseded by ADR-0016 for the fallback's existence (not for its
  activation, which is still pending).

## 6. Dev-environment bootstrap (recovery of the toolchain itself)

### RS-7 — One command restores the dev environment after a runtime restart

**Layer: [Shared]** — general dev-environment recovery discipline (one
command restores the toolchain); the script name and the EPERM quirk
are Relay's.

- **How.** Keep a single bootstrap script (KANSO Relay:
  `scripts/bootstrap-dev.sh`) that reinstalls the toolchain
  (pnpm), dependencies, and databases from scratch and exits 0.
  It must tolerate the environment's quirks (e.g. EPERM on
  lockfile operations) rather than failing on them.
- **Verify.** Simulate a runtime replacement (RS-5 step 2) and
  record the bootstrap exit code and wall time.
- **Source.** KANSO Relay M4: auto dev-env bootstrap added; M5
  simulation: bootstrap exit 0 in ~11 s (861 packages reinstalled,
  PostgreSQL back up).

## 7. Limits of this SOP (not yet applicable)

- **No production backup schedule.** `backup-rotate.sh` exists
  with tests (21/21), and rotation + restore were verified for real
  on trial/scratch data post-MVP (RS-1), but no production backup
  schedule has been set and no production restore has ever been
  verified. Owner follow-up item #5.
- **No real VM-replacement drill.** Simulation only (RS-5); drill
  preparation verified 17/17, the real drill has not run.
- **Fallback exists but is not yet activated.** See RS-6 — the
  staleness-gated second hook (ADR-0016) is implemented and tested
  but starts DISABLED; installing/enabling it and running a live
  fallback drill are still open, and harness-down remains uncovered.
- **No production incident runbook.** No production deployment has
  taken place, so there is no incident severity, paging, or
  comms procedure. Write it as part of operational acceptance
  before production, not after the first incident.
