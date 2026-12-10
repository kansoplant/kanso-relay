# Recovery verification (M5, Worker C — Failure Recovery)

Status: **verified on this machine 2026-12-08** (live kill/restart
runs, not design claims). The M3 record (2026-12-07) is kept below
unchanged as history; §4 lists what is still NOT verified — do not
read this document as a full MVP acceptance result.

## 1. M5 verification — method and environment

- **Driver:** `scripts/m5-recovery-verify.sh` (re-runnable, exit 0
  only when every scenario passes). Final clean run:
  **2026-12-08 03:37–03:44 UTC (10:37–10:44 +07), PASS=36, FAIL=1,
  PARTIAL=1.** Full transcript (the evidence):
  `docs/recovery/runs/2026-12-08-m5-recovery.log`.
- **Stack:** this branch's build (`apps/api/dist`, migrations `Init`
  + `Allowlist` + `RenewalCount`), API on **port 3101** against
  scratch database `kanso_relay_recov5` (created for the run; restore
  target `kanso_relay_recov5_restore`). PostgreSQL **16.16**, real,
  local. Test agents `muse-hanah` (admin) + `muse-peter`, seeded by
  SQL; tokens in `~/.cache/kanso-relay-m5/token/` (mode 600, never
  printed). All message data simulated (`m5-recov ...` texts). No
  real agent data. The sibling worker's API on port 3000 (database
  `kanso_relay_dev`) was not touched.
- **Simulated worker:** `apps/hook/sim-worker.sh` — synchronous
  stand-in for a real worker: takes the hook's wake payload (IDs
  only), reads the claimed messages through the MCP `inbox` tool
  (`status=claimed`), verifies every payload ID is present, acks via
  the MCP `ack` tool, and logs one JSON timing line per wake
  (`wake_start_ms` / `inbox_read_ms` / `ack_ms`). It makes no model
  call. `apps/hook/sim-runtime.sh` is a **simulated** Hatch runtime
  defining `wake` as a synchronous call to the sim worker — it proves
  the hook side of the `WAKE_COMMAND=hatch` path, not the real
  runtime (see §1.1).
- **Harness bugs found and fixed during the runs** (documented so a
  re-run does not re-learn them): (1) the driver's `start_api`
  recorded the subshell's PID, not node's, so `stop_api`/`kill -9`
  left node running — fixed with `exec` so `$!` is node itself;
  (2) a shim-PATH simulation of "pnpm missing" hid `/usr/bin`, so a
  reinstall could never become visible — replaced by moving the real
  pnpm binary aside with a trap restore; (3) `command -v pnpm` in a
  shell that already ran pnpm returns the hashed path even after the
  file is moved — the driver's "pnpm on PATH?" line is unreliable;
  bootstrap's own log ("pnpm not found — installing") is the
  evidence; (4) empty-string equality made vacuous PASSes (empty
  counts, empty batch IDs) — checks now require non-empty values;
  (5) a requeued entry carries the M2 retry backoff (+10 s), so the
  first re-claim after lease expiry returns nothing — the driver
  polls the hook up to ~40 s; (6) the outbox test sent as the
  recipient, so its messages landed in the sender's queue and the
  cleanup ack was vacuous — it now sends as the sender.

### 1.1 (a) Native wake, real end-to-end — mandatory criterion 1: FAIL

**Correction 2026-12-08 (ADR-0014): the original evidence in this
section was wrong, and the FAIL reason is restated below. What was
wrong: the investigation looked for a `wake` subcommand in the
`hatch` binary and for a file defining `wake` in the repo, and
concluded no wake mechanism exists. In fact the wake mechanism is
the harness stdout protocol and its runtime file existed all along
at `~/hooks/runtime/hatch_hook_runtime.sh` (the file the PoC hooks
used): the harness runs the registered hook script with
`HATCH_HOOK_RUNTIME` pointing at it, its `wake()` prints one line,
`HATCH_HOOK_RESULT:{"decision":"wake",...}`, and exits the hook
process at once; the harness reads the line and spawns the worker.
The `hatch` binary never had a wake path and never needed one.
What the original bullets below correctly established is narrower:
with no hook definition registered and no runtime wired up, the
full chain had never been demonstrated. The bullets are kept as
the record of what was checked, with the false inference struck.**

- `hatch` on this machine is a daemon service binary
  (`/opt/hatch/bin/hatch`, `ELF 64-bit`, `--help` prints "Hatch
  daemon service binary", options `-h`/`-V` only — no wake
  subcommand, no other CLI). *(True, but irrelevant: the wake does
  not go through this binary.)*
- `HATCH_HOOK_RUNTIME` is unset in the environment and no file
  defining a `wake` function exists anywhere on disk (searched
  `~/hooks/`, `~/.hatch`, `/opt/hatch`). *(False as written: the
  search missed `~/hooks/runtime/hatch_hook_runtime.sh`, which
  defines `wake` at line 56 of that file's `_hatch_hook_emit`
  path. `HATCH_HOOK_RUNTIME` being unset in an interactive shell
  is expected — the harness sets it when it invokes a hook; the
  wrapper `apps/hook/kanso-relay-hook.sh` also defaults it.)*
- `hook.sh` with `WAKE_COMMAND=hatch` and no runtime exits 2
  ("hook: WAKE_COMMAND=hatch but no runtime `wake` function") —
  verified live in the run (S1a PASS as a negative check). *(True
  and still valid as a config-error check.)*
- **Verdict: FAIL — restated reason.** No end-to-end real wake has
  been demonstrated with a registered hook definition: the full
  chain (message sent → hook detects → real worker woken → reads
  via MCP inbox → ack) could not be demonstrated, because no
  definition was registered at the time. The FAIL is about missing
  end-to-end verification, **not** about a missing wake mechanism.
  The reuse work (task WAKE-REUSE-2026-12-08, branch
  `reuse/native-hook`) registers the definition
  (`~/hooks/definitions/kanso-relay-hook.json`, starts DISABLED,
  dry-run first) and verifies the chain end to end.
- What WAS demonstrated (S1b): the hook side, with the simulated
  runtime — 1 message, sent 1796701082100 ms → wake started
  1796701082354 ms → acked 1796701082530 ms (**send→ack 430 ms**,
  uncongested). The hook correctly calls the runtime's `wake` with
  the payload, holds the flock for the whole synchronous wake **in
  the simulated configuration** (the sim runtime blocks until the
  worker finishes — on the real harness path `wake()` exits the
  hook process at once and the flock is released at the wake, see
  ADR-0014), and records seen IDs only on success.
- **Operational consequence (corrected 2026-12-08):** the real wake
  mechanism is the harness stdout protocol (ADR-0014), not hook
  polling + a cron fallback — **no cron fallback exists** (none was
  ever registered; a cron running `hook.sh --once` could not wake a
  worker anyway, see `docs/deployment/hook.md` §5). Do not rely on
  `WAKE_COMMAND=hatch` in production until the end-to-end chain
  with the registered definition is demonstrated (task
  WAKE-REUSE-2026-12-08).

### 1.2 (b) p95 latency measured — mandatory criterion 2: PASS (with scope)

Per-message send→ack latency (hook `--loop`, 2 s poll in the
harness, sim worker with 200 ms simulated work, 10 messages sent
back-to-back, each claimed as one batch):

| Run | n | p50 | p95 | max | missing |
|---|---|---|---|---|---|
| S2 burst10 (uncongested) | 10 | 893 ms | **1,098 ms** | 1,162 ms | 0 |
| S2b postrestart10 (after API restart) | 10 | 782 ms | **879 ms** | 962 ms | 0 |

Both runs: 1 batch, 10/10 acked, 0 missing. (Earlier runs of the
same scenario measured p95 838 ms / 840 ms / 917 ms uncongested and
1,178 ms / 1,354 ms / 1,688 ms post-restart; the numbers move with
machine load — sibling workers were active on the same VM — but all
stayed ~1–2 s, far inside the A2 thresholds of median ≤ 30 s /
p95 ≤ 60 s.) Scope: simulated worker (200 ms work), local relay,
10-message bursts. This is the recovery-context p95 the M3
conditional criterion asked for (after restart / under kill); a
production p95 with real workers and real load still needs Worker B's
performance run.

### 1.3 (c) Recovery after VM replacement — mandatory criterion 3: PASS by simulation

S3 (final run, 03:38:07–03:38:26 UTC):

- Seeded 3 pending messages (pending=3).
- Simulated host loss: stopped the API, stopped PostgreSQL 16
  (`pg_ctlcluster 16 main stop`, cluster `down`), deleted
  `node_modules`, moved `/usr/bin/pnpm` aside (trap restores it).
- One-command restore: `scripts/bootstrap-dev.sh` → exit 0 in
  ~11 s. Its log: "pnpm not found — installing pnpm@9.15.4",
  "installed pnpm via npm -g", "OK: pnpm 9.15.4", "cluster 16/main
  is down — starting it", "OK: PostgreSQL 16 cluster 'main' is
  online", role password reset, dev/test databases left untouched,
  "installing dependencies (pnpm install --frozen-lockfile)",
  "Packages: +861", "OK: dev environment ready".
- After restore: pending **3 == 3** (same count); the hook +
  sim worker redelivered and acked exactly the 3 seeded message IDs
  (**0 lost, 0 extra**); queue empty afterwards.

**What this does NOT verify:** a REAL new VM (different host, disk,
IP, TLS, secret store, data restored from backup only). The
simulation proves the data survives environment loss on this host
(PostgreSQL data directory intact) and the one-command restore works;
it does not prove a fresh host can be rebuilt from backup alone.
That still needs a fresh-host run: provision a clean host, install
from the repo, restore the database from a `pg_dump` backup (S4
proves the dump/restore), restore the master key from the secret
store, start the API, verify the pending queue and one redelivery.
Until then, criterion (c) is **PASS by simulation, real-VM run
still open**. The safe plan for that run is
`docs/recovery/vm-replacement-drill-plan.md` (prerequisites, steps,
pass/fail, rollback, and the absolute do-not-touch list for the
running environment) — the drill itself needs Owner approval of
that plan before it runs.

### 1.4 Backup / restore (S4): PASS, with one PARTIAL

- `pg_dump` of `kanso_relay_recov5` (18 messages, 4 claimed +
  unacked at dump time): exit 0, 41,604 bytes.
- Restore into `kanso_relay_recov5_restore`: exit 0.
- Row counts identical: agents 2, agent_tokens 2, threads 1,
  thread_members 2, messages 18, queue_entries 18,
  processed_events 14, audit_logs 19 (both sides).
- Per-table checksums identical (md5 over whole-row text, id
  ordered): agents `5bc38d22…`, threads `a08ccbc6…`, messages
  `6fd571f9…`, queue_entries `30f0d760…`, processed_events
  `d4dd177d…` (full hashes in the run log).
- The claimed batch (4 entries) survives the restore with status
  `claimed`; the batch was then acked cleanly on the live DB.
- The dump contains **no token plaintext** (checked against both
  test tokens; only SHA-256 hashes are stored).
- **PARTIAL — backup retention:** the 7-day rule is a documented
  policy (`docs/recovery/backup-restore.md` §2) plus the constant
  `BACKUP_RETENTION_DAYS = 7` in `packages/shared/src/constants.ts`,
  but that constant is referenced nowhere — **no implemented backup
  rotation job, script or cron exists**. Message TTL purge itself
  (7 days unacked / 24 h acked) IS code-enforced by
  `RetentionService` (24 h interval) and covered by the
  `messaging-queue-retention` e2e suite (see §2, A11). The gap is
  backup-file retention only: old backup files are never deleted by
  anything in the repo. Needs an Owner decision on where backups live
  plus a rotation job (M5 follow-up).

### 1.5 Kill -9 API mid-claim + real 300 s lease expiry (S5, A7): PASS

- Sent 2 messages, claimed as one batch (unacked), `kill -9` the
  API: port 3101 closed; restarted the same build against the same
  database.
- After restart: the **same batch ID**, both entries still
  `claimed` (claimed=2, pending=0) — the lease lives in PostgreSQL,
  not in API memory.
- **Real wall-clock wait: 305 s** (lease expires 10:43:55 +07;
  wait done 03:44:03 UTC). No backdating — this closes the M3 gap.
- After expiry, hook polls (retry backoff +10 s respected):
  re-claimed the **same 2 message IDs** under a new batch;
  `attempt_count` = 2; sim worker read via MCP inbox and acked both.
- `processed_events` 25 → 27 (**+2: exactly one effect per
  message, no duplicate effect**); queue empty at end.

### 1.6 PostgreSQL restart mid-processing (S6): PASS

- 3 messages claimed as one batch (unacked); `pg_ctlcluster 16
  main restart` while the API was stopped, then API restarted.
- After restart: claimed=3, pending=0, **same batch ID**;
  acked cleanly (`acked: [3 ids], missing: []`); queue empty.
  `processed_events` 18 → 21 (+3).

### 1.7 Kill hook mid-poll (S7a): PASS

- Hook `--loop` with an 8 s simulated worker; `kill -9` the hook
  loop while the wake was in flight (batch recorded in
  `state/worker.info`).
- The orphaned worker process kept running and **acked its whole
  batch (1/1)**; the next hook run woke nothing new (acked total
  unchanged — no duplicate wake); queue empty. The flock is held by
  the hook process, so the OS released it on kill — no stale lock.

### 1.8 Kill outbox mid-drain (S7b, A13): PASS

- 3 entries spooled (relay "down"); drain through a slow reverse
  proxy (3 s/request) to the real relay; `kill -9` the drain
  mid-flight (2nd request in flight).
- After kill: **2 lines survive in `.processing`**, 0 in the spool.
- Recovery drain: `sent: 2, pending: 0`; messages 22 → 25
  (**+3 exactly once** — the in-flight entry was deduped by
  `idempotencyKey`); outbox fully drained (0 pending, 0
  processing); the cleanup hook claimed the batch of 3 and acked it.

## 2. Acceptance criteria verdicts (M5 scope)

| Criterion | Verdict | Evidence |
|---|---|---|
| A7 — Crash before ack → requeue after lease, re-delivered with exactly one effect | **PASS** | §1.5: real 300 s wall-clock expiry, same 2 IDs redelivered, `attempt_count` 2, `processed_events` +2, 0 duplicate effect |
| A10 — Kill/restart relay with pending messages → pending intact, no loss | **PASS** (real-VM run still open) | §1.3 (env-loss simulation, 3==3, exact IDs), §1.5 (API kill, same batch), §1.6 (PostgreSQL restart, same batch). A real new-VM rebuild from backup is still untested — see §4 |
| A11 — Retention purge matches TTL (checked directly in DB; test env may use shortened TTL) | **PASS** | `pnpm test:e2e` 2026-12-08: 13 suites, 83 passed / 6 skipped / 0 failed, including `messaging-queue-retention.e2e-spec.ts` (shortened TTL in test env, DB-checked). Message TTL constants: 7 d unacked / 24 h acked, purge interval 24 h |
| A13 — Relay down → send 3, relay back → all 3 delivered exactly once | **PASS** | §1.8 live kill-mid-drain + M3 `outbox.test.sh` (32 checks, incl. the A13 scenario) |

Test-suite totals on this branch, 2026-12-08: lint pass; build
pass; unit `pnpm test` — shared 5/5, API 135/135, web 65/65;
e2e `pnpm test:e2e` — 13 suites passed, 83 tests passed, 6
skipped, 0 failed (real PostgreSQL 16.16, scratch DB
`kanso_relay_test`); hook `hook.test.sh` 37 checks (M3),
`outbox.test.sh` 32 checks (M3), `renew.test.sh` 8 checks (M3).

## 3. Mandatory M3-conditional criteria — final status

1. **Real native wake end-to-end: FAIL** (§1.1). No end-to-end
   real wake has been demonstrated with a registered hook
   definition. The corrected mechanism is the harness stdout
   protocol via `~/hooks/runtime/hatch_hook_runtime.sh` (ADR-0014);
   the earlier claim that no wake runtime exists was wrong. The
   verified operational mechanism is hook polling (10 s) through
   the registered definition, with p95 ~1.1 s measured (§1.2).
   There is no working cron fallback (§1.1, `docs/deployment/hook.md`
   §5). MVP acceptance cannot claim a real native wake until the
   end-to-end chain is demonstrated.
2. **p95 latency measured: PASS** (§1.2). p95 1,098 ms
   uncongested, 879 ms after API restart (10-message bursts, sim
   worker, local relay) — far inside A2 (p95 ≤ 60 s).
3. **Recovery after VM replacement: PASS by simulation, real-VM
   run still open** (§1.3). One-command bootstrap restore verified
   (exit 0, ~11 s, queue intact, exact redelivery). A real fresh
   host rebuild from backup is not yet done.

## 4. NOT verified (do not claim these)

- **Real native wake** (§1.1) — FAIL, see above (missing
  end-to-end demonstration with a registered definition; the wake
  mechanism itself exists — ADR-0014).
- **Recovery after a real VM replacement** (§1.3) — simulated
  only; needs a fresh-host run (provision, restore from backup,
  restore master key, verify queue + redelivery).
- **Backup retention rotation** (§1.4) — the 7-day rule has no
  implemented enforcement; no rotation job, script or cron exists.
- **Production deployment** — nothing in this verification deploys
  anything; production hosting, TLS, secret store and the Owner
  decisions in `docs/deployment/production.md` (D-1–D-9) are still
  open. No production deployment without separate Owner approval.

---

# M3 record (2026-12-07, Worker B) — kept as history

Status: **verified on this machine 2026-12-07** (live kill/restart runs,
not a design claim). What was NOT verified is listed explicitly in §3 —
do not read this document as a full M5 acceptance result.

## 1. Method and environment

- API: this branch's build (`apps/api/dist`, migrations
  `Init` + `Allowlist` + `RenewalCount` all applied), run on
  **port 3100** against a scratch database `kanso_relay_recov`
  (created for this run, dropped afterwards). Test-only agents and
  tokens were seeded by SQL and destroyed with the database.
- The sibling worker's API on port 3000 (database `kanso_relay_dev`)
  was **not touched** and was not part of this verification. (Its
  `nest start --watch` instance restarted itself once during this
  run, apparently on source changes, and came back healthy with its
  own queue depth unchanged — observed, not caused by this task.)
- Hook: the M3 REST hook in the working tree at verification time
  (`apps/hook/hook.sh`, ADR-0011 — the sibling hook worker's
  uncommitted change, not the M1 file-queue hook committed on this
  branch). It was run in test mode (wake appends to
  `results/wakes.jsonl`, no real worker) against the scratch relay
  on port 3100.
- All message data is simulated (4 probe messages total, 2 per
  scenario). No real agent data.

## 2. Verified

### 2.1 API kill/restart with pending messages (spec §8 A10)

- Sent 2 messages (Hanah → Peter); `GET /queue` showed 2 pending.
- `kill -9` the API process; port 3100 dead; restarted the same
  build against the same database.
- After restart: `GET /queue` showed the **same 2 message IDs**,
  still pending; `/health` reported `queueDepth: 2`. **0 lost.**

### 2.2 API kill/restart with a claimed-but-unacked batch

- Claimed the 2 pending entries as one batch
  (`ea0326c4-…`, lease 300 s, `renewalCount: 0`).
- `kill -9` the API **without acking**; restarted.
- After restart: `GET /queue?status=claimed` showed the **same
  batch ID** with both entries still claimed — the lease survives
  a relay restart (it lives in PostgreSQL, not in API memory).

### 2.3 Lease expiry → requeue → redelivery (FR-M4/FR-M7)

- Backdated `leased_until` by 1 s in the database (simulated
  expiry; see §3 for the wall-clock caveat).
- `GET /queue` requeued the expired batch on read: both entries
  pending again, same message IDs.
- Immediate re-claim returned `count: 0`: the requeued entries
  carry the M2 retry backoff (`next_retry_at` = +10 s for
  `attemptCount` 1). After backdating `next_retry_at` (simulated
  backoff elapsed), re-claim returned the **same 2 message IDs**
  with `attemptCount: 2`, under a new batch; acking that batch
  succeeded for both entries. **0 lost, 0 duplicate effect**
  (re-delivery is the specified at-least-once behaviour; the
  processed registry + idempotent ack is what prevents a second
  business effect — see the M2 e2e suite).

### 2.4 Hook restart (FR-W5, hook side)

- Run 1 (`hook.sh --once`): claimed 2 pending, **woke exactly
  once** with both message IDs; `state/seen.txt` recorded both.
- Run 2 immediately (restart, lease still alive): silent
  ("queue empty"), **no second wake** — the claimed batch is
  invisible to a new claim while its lease lives.
- Simulated lease + seen-TTL expiry (backdated `leased_until`
  in the DB and `seen.txt` timestamps by 300 s, past the 240 s
  seen TTL): run 3 claimed nothing — the requeued entries were
  still inside their 10 s retry backoff (same backoff as §2.3).
  After backdating `next_retry_at`, run 4 re-claimed the **same
  2 message IDs** under a new batch and woke again (a legitimate
  retry after lease expiry, not a duplicate); the batch was then
  acked cleanly.

### 2.5 Outbox crash safety (design + test, FR-M10)

- `drain` moves the spool to a `.processing` file before sending;
  a kill mid-drain leaves entries in `.processing`, and the next
  drain recovers them first. A send that completed but was not
  yet removed from `.processing` is re-sent on recovery and
  deduped server-side by `idempotencyKey` (returns `duplicate`).
- Covered by `apps/hook/outbox.test.sh` (32 checks, incl. the A13
  relay-down → 3 sends → relay-up → all 3 delivered exactly once
  scenario). A live kill-mid-drain was **not** performed — see §3.

## 3. NOT verified in M3 (superseded by M5 where noted)

- **Real 300 s lease expiry by wall-clock wait.** Expiry and
  backoff were simulated by backdating `leased_until` and
  `next_retry_at` (and `seen.txt` timestamps). The code path is
  the same (`requeueExpired` + claim filter), but a real 300 s
  wait was not done. **Closed in M5 (§1.5): real 305 s wait.**
- **Recovery after VM replacement** (spec §3.3 FR-W5, criterion
  A10 in full). That is a formal M5 acceptance test: new VM,
  restore from backup, verify pending delivery. Nothing here
  substitutes for it. **Partially closed in M5 (§1.3): simulation
  PASS, real-VM run still open.**
- **PostgreSQL restart / host reboot.** Pending entries live in
  PostgreSQL, so A10 above plus PostgreSQL durability implies
  survival, but the database process itself was never restarted
  in this run. **Closed in M5 (§1.6): live restart, same batch.**
- **Kill of the hook mid-poll-cycle.** A poll cycle is short and
  each consume step is an atomic file rename (M1 hook) or a
  server-side claim (M3 hook); the worst case of a crash between
  steps is a duplicate-suppressed file or a lease that expires
  and requeues — reasoned from the code, not observed by killing
  the process mid-cycle. **Closed in M5 (§1.7): live kill -9
  mid-wake.**
- **Outbox drain killed mid-flight.** Recovery via `.processing`
  is implemented and unit-tested, but no live `kill -9` during a
  drain was performed. **Closed in M5 (§1.8): live kill -9
  mid-drain.**
- **Backup/restore procedure** (`docs/recovery/backup-restore.md`).
  The procedure document exists; an actual restore was not
  exercised in this task. **Closed in M5 (§1.4): live dump/restore
  with row counts + checksums; backup rotation still open.**
