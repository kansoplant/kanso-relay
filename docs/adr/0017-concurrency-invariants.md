# ADR-0017: Concurrency invariants are enforced by the database and by single conditional writes (Codex findings 4.1–4.4)

- Status: Accepted (2026-12-08, independent technical review remediation)
- Deciders: Hanah (Chief Agent), coordinator verification of the merged fixes
- Related: ES-14, ES-15, ES-16, ES-18; QG-7; specification §5 (at-least-once delivery); ADR-0003 (versioned migrations); ADR-0012 (lease renewal)
- Source findings: independent technical review (Codex, 2026-12-08), findings 4.1–4.4, all CONFIRMED High severity

## Context

The review found four concurrency defects, all confirmed by repro
tests that failed on base `14429af` and passed on the fix branches:

1. **4.1 — Queue ack was not bound to batch or lease.** `ack()` read
   the entry, then `save()`d it as acked. A stale batch (the entry
   had been re-claimed under a new batch) or an expired lease could
   still ack the entry, silently dropping a message that was being
   processed under another batch.
2. **4.2 — Expired-lease processing could race.** Both requeue
   paths read expired entries, then updated them. Ten concurrent
   `requeueExpired()` calls dead-lettered one entry ten times
   (count 10 instead of 1).
3. **4.3 — DM thread creation had no database unique invariant.**
   Ten concurrent `createThread` calls for the same pair created
   nine distinct DM threads. The application checked for an
   existing thread first, then inserted — a classic check-then-act
   race.
4. **4.4 — Break-glass purge/inspect were not atomic with audit.**
   `purgeMessage` deleted the message first and wrote the audit
   row afterwards, outside any transaction; `inspectMessage`
   decrypted and returned content before auditing. An audit failure
   left a deleted message with no audit record, or a disclosure
   with no audit record.

## Decision

Concurrency invariants are enforced by the database and by single
conditional writes, not by application sequencing:

- **Ack (4.1).** One conditional `UPDATE ... RETURNING` per entry:
  `WHERE id = $1 AND recipient_agent_id = $2 AND ($3::uuid IS NULL
  OR batch_id = $3) AND status = 'claimed' AND leased_until > $4`.
  A wrong batch or an expired lease returns zero rows, so the entry
  lands in `missing` and stays untouched. The MCP path passes
  `batchId = null`, so the batch predicate is skipped but the
  live-lease predicate still applies. The `ack()` 404 rule is
  narrowed: 404 only when the batch is unknown *and* no entry in
  `entryIds` belongs to the caller; otherwise stale-batch acks land
  in `missing`.
- **Requeue (4.2).** Both requeue paths (standalone
  `requeueExpired()` and in-transaction `requeueExpiredInTx()`
  inside `claim`) share one helper, `requeueExpiredBatch()`. Each
  branch is a single conditional `UPDATE ... RETURNING` (requeue
  branch: `status='claimed' AND leased_until <= now AND
  attempt_count < max`; dead-letter branch: `attempt_count >=
  max`); counts come from RETURNING rows. Backoff is computed in
  SQL with the same base/max constants. No migration was needed.
- **DM threads (4.3).** Migration `DmPairIndex` adds
  `dm_agent_a_id` / `dm_agent_b_id` (LEAST/GREATEST canonical
  pair), backfills in-migration, fails loudly on pre-existing
  duplicate pairs or malformed DM threads (≠ 2 members), and adds
  three CHECKs plus partial unique index `UQ_threads_dm_pair` on
  `kind = 'dm'`. `createThread` writes the canonical pair in the
  same transaction as the thread row and catches `23505` (DM only)
  to return the winning thread.
- **Purge/inspect (4.4).** `AuditService.record(input, manager?)`
  is manager-aware. `purgeMessage` and `inspectMessage` run in one
  `DataSource.transaction`, audit-first: an audit failure rolls
  back the whole operation.
- **Module boundaries (4.6, recorded here because the exception
  list is this ADR's companion).** The five sanctioned
  joint-transaction writes are listed as approved exceptions in
  `ARCHITECTURE.md` §4 rule 7 and enforced by
  `module-boundaries.spec.ts` (fails 2/5 with an empty exception
  list). The service-method refactor (manager-accepting owner
  methods) is deferred; the exception list + test is the fix now.

## Consequences

- Acks, requeues and DM creation are safe under concurrency by
  construction; the repro suites prove it (`queue-ack-binding`
  e2e 6/6; `messaging-dm-concurrency` e2e 2/2; `admin.service.spec`
  6/6 audit-failure ⇒ rollback).
- The DM migration is fail-loud: if the trial database already
  holds duplicate DM threads, the migration refuses to apply and
  names the pairs — duplicates must be merged by hand first (see
  the trial redeploy note in the remediation plan §5).
- The 23505-catch pattern is the same shape as `sendMessage`
  (return the winner); callers never see a 23505 from a DM race.
- Retention filtering (4.5) is recorded in ES-17, not here: it is
  a set-based SQL change, not a concurrency invariant.

## Alternatives considered

- **Application-level locking (advisory locks / mutexes).** Rejected:
  the app runs as one process now, but the invariant must survive
  multiple processes and restarts; a database constraint survives
  both.
- **Retry-on-conflict loops for DM creation.** Rejected: retries
  hide the race and can still duplicate under load; the unique
  index + return-the-winner is deterministic.
- **Two-phase ack (claim-check then ack).** Rejected: any check
  separated from the write by time reintroduces the race; the
  single conditional write is the check and the write.
