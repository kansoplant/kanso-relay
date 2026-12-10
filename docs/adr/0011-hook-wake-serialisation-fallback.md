# ADR-0011: Wake serialisation and fallback polling interval (M3)

- Status: Accepted (2026-12-07, M3) — **partially superseded by
  ADR-0014 (2026-12-08)**: §1's claim that the flock is held
  "including the synchronous wake" is false on the real harness
  path (`wake()` exits the hook process at once; the flock
  serialises poll cycles only), and §3's 60 s cron fallback was
  never registered and could not wake a worker anyway. See
  ADR-0014 for the verified mechanism, the H2 verdict and the
  proposed fallback. **§3 is further superseded by ADR-0016
  (2026-12-08)**: the fallback is implemented as a harness-polled,
  staleness-gated hook (`HOOK_FALLBACK_MODE=1`, 60 s poll), NOT as
  the Muse cron worker ADR-0014 §3 proposed — that proposal was
  rejected because a 60 s Muse cron burns one agent turn per tick
  (1,440/day) even with an empty inbox, violating the Owner's
  first fallback priority. The 240 s seen TTL (§2) and the
  lease/claim contract it relies on are unchanged.
- Deciders: Hanah (Chief Agent), per project approval record
- Closes: specification §9 open points 2 (wake serialisation, FR-W4)
  and 3 (fallback polling interval, FR-W6)

## Context

FR-W4 requires that when the previous worker is still running, the
next batch is queued/serialised rather than starting a concurrent
duplicate worker for the same agent. PoC phase 1 observed a 26.43 s
wake delay on its third event while the previous worker was still
running, but did not fix the exact mechanism. FR-W6 requires a
periodic poll as a fallback when the hook mechanism is unavailable,
with the interval to be confirmed in M3. Both points were open in
specification §9.

Constraints from the M2 API contract (`docs/api/rest.md` § queue):

- `POST /queue/claim` is atomic and takes ALL pending entries (max
  100) with one `batchId` and a 300 s lease; claimed entries are
  invisible to other claims until the lease expires.
- Expired leases return entries to `pending` automatically on the
  next queue read/claim; `POST /queue/ack` is idempotent via the
  `processed_events` registry.
- A re-delivery after lease expiry is therefore a legitimate retry,
  not a duplicate — any local dedup must not suppress it, or a
  crashed worker's batch would be lost.

## Decision

### 1. Serialisation: synchronous wake + whole-cycle flock + defer the claim

- Each agent runs the hook with its **own** `HOOK_BASE_DIR` (state
  files are per-agent; two agents never share a lock).
- One poll cycle holds an **exclusive non-blocking `flock` on
  `state/worker.lock` for the whole cycle, including the wake**.
  The hook runs the wake command **synchronously** (it returns only
  when the worker is done) and releases the lock when the cycle ends.
- A second hook instance — or the cron fallback — that finds the
  lock held **exits immediately (exit 0) without polling or
  claiming**. The pending entries stay `pending` on the server and
  are claimed on the next poll after the worker finishes. Batches
  therefore run strictly one after another, in claim order.
- There is **no local pending queue** in the hook. A local queue
  would have to survive hook restarts and would race the 300 s lease:
  a batch queued locally past its lease would be re-claimed by the
  next poll while still sitting in the local queue (double wake), or
  lost if the hook died with the queue file. The server already holds
  the queue durably in PostgreSQL; the hook defers to it.
- The lock is held by the hook process itself, so the **OS releases
  it if the hook crashes or the VM restarts** — a stale lock is
  impossible by construction. No PID file, no PID-reuse hazard.
- The wake command **must be synchronous**. An async launcher (one
  that spawns the worker and returns at once) releases the lock while
  the worker is still running, and the guarantee degrades to
  "one wake per poll cycle". `WAKE_COMMAND` is validated at startup
  (must exist and be executable); the contract is documented in
  `apps/hook/README.md` and `docs/deployment/hook.md`.
- A genuinely stuck worker (never returns) stalls that agent's queue
  until an operator intervenes. This is deliberate fail-safe
  behaviour: stalling loses nothing (entries stay pending / expire
  back to pending), while killing the worker automatically could
  orphan its children and cause a duplicate worker. The stall is
  visible: `state/worker.info` records the hook PID, start time and
  current `batch_id`, and the relay's queue depth is visible in
  `GET /admin/queues`.
- Consequence for latency: a batch that arrives while the worker is
  busy waits for the worker to finish plus at most one poll interval
  (10 s). This is inside NFR-1 (burst of 5 in ~1 s → last worker
  starts ≤ 180 s) as long as one worker run stays well under 180 s;
  a worker that routinely runs longer than that is an operator issue,
  not a hook issue.

### 2. Local dedup window: seen TTL 240 s (< 300 s lease)

- `state/seen.txt` records `<epoch_seconds> <message_id>` at
  wake-dispatch time. A re-delivered message ID is suppressed only
  while the sighting is **younger than 240 s**
  (`HOOK_SEEN_TTL_SECONDS`, default 240).
- 240 s is deliberately shorter than the 300 s lease: a re-delivery
  can only reach the hook after the lease expired (≥ 300 s after the
  first claim), by which time the seen entry has expired and the
  retry IS woken. Inside one lease window a re-delivery is a
  duplicate and is suppressed. The server-side processed registry +
  idempotent ack (M2) remains the primary dedup; the local seen file
  is a second layer for re-delivery inside the lease window.

### 3. Fallback polling interval: 60 seconds

- When the hook mechanism is unavailable (hook not registered,
  runtime down), a cron job runs `hook.sh --once` every **60 s**
  (`* * * * *`), with the **same** `HOOK_BASE_DIR` as the hook, so
  hook and fallback share the lock and the seen file and can never
  run a worker concurrently.
- Why 60 s:
  - Latency in degraded mode: median detection ~30 s, worst case
    ~60 s plus worker-start time — roughly 1–2× the NFR-1 targets
    (median ≤ 30 s, p95 ≤ 60 s), not an order of magnitude worse.
    A 5-minute interval would put degraded median latency at ~150 s
    and breach p95 badly; a 30 s interval would only halve the
    detection delay while doubling request volume for a mechanism
    that is, by definition, already degraded.
  - Cost: 1 request/minute/agent (1,440/day) — negligible against
    the 60 req/min/agent rate limit and against the hook's own
    6 req/min at the 10 s interval.
  - Operability: 1 minute is the standard cron granularity
    (`* * * * *`); no sub-minute scheduler is needed.
- The fallback never loses messages: it only polls and claims; the
  queue lives in PostgreSQL. A failure only increases latency.
- The fallback must be **disabled or left harmless while the hook
  runs normally**: because both share the lock, a fallback tick that
  lands while the hook is mid-cycle simply defers (exit 0), so
  leaving the cron enabled is safe — but it is still documented as
  fallback-only, and the deployment guide tells the operator to
  check the hook first when latency degrades.

## Consequences

- Positive: exactly one worker per agent at any time, with no new
  moving parts (flock is POSIX, no daemon, no PID management); crash
  recovery is free (OS releases the lock, lease requeues the batch);
  the fallback is the same script with the same state, so there is
  one mechanism to understand and test.
- Negative: a stuck worker stalls the agent's queue (operator must
  intervene; see §1); a batch arriving during a long worker run
  waits for the whole run (bounded by worker runtime + 10 s).
- Negative: the guarantee depends on the wake command being
  synchronous; an async `WAKE_COMMAND` silently weakens it. This is
  validated as far as possible at startup (executable check) and
  documented as a contract, but it cannot be enforced at runtime.
- The `wake` function of the real Hatch runtime has NOT been verified
  end-to-end on this machine (no live runtime wake was performed):
  whether it blocks until the worker finishes is an open verification
  item for M5. Until then, `WAKE_COMMAND=hatch` relies on the
  documented contract; the file mode (default) is the tested mode.

## Alternatives considered

- **Local pending queue in the hook** (claim the batch, store it in
  `state/pending.jsonl`, wake when the worker frees): rejected — the
  queued batch's lease keeps ticking; after 300 s the server
  requeues it, the next poll re-claims it, and the hook would wake
  the same batch twice (once from the local queue, once from the
  re-claim); a hook restart with a non-empty local queue risks
  losing the queued batch entirely.
- **Detached/async worker** (spawn the worker in the background,
  track its PID in a lock file): rejected — PID files need staleness
  detection, PID-reuse guards and a kill path for stuck workers;
  the flock held by the hook process itself gives the same
  serialisation with none of that machinery, and crash cleanup is
  done by the OS.
- **Run the worker synchronously but without a lock** (rely on the
  server-side atomic claim): rejected — the claim prevents taking
  the same entry twice, but two hook instances could each claim a
  different batch and run two workers concurrently for the same
  agent, which is exactly what FR-W4 forbids.
- **Fallback interval 5 minutes**: rejected — degraded median
  latency ~150 s, too far from the NFR-1 targets for a mechanism
  whose only job is to bound the damage when the hook is down.
- **Fallback interval 30 seconds**: rejected — only a marginal
  latency improvement over 60 s for double the requests; the hook's
  10 s poll is the primary mechanism and the fallback does not need
  to approximate it.
- **Fallback interval 15 minutes (current Agent Relay cron)**:
  rejected — the status quo being replaced; median latency ~7.5
  minutes is a different service level, not a fallback.
