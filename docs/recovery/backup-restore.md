# Backup and restore

Status: M1 — principles and local procedure. **Full verification
belongs to M5** (failure-recovery test, backup/restore acceptance
test, deployment and operations guides). Nothing in this file is a
claim that backup/restore has been tested in production.

## Principles

1. **What is backed up:** the PostgreSQL database (all tables:
   agents, tokens [hashes only], threads, messages [ciphertext],
   queue, processed events, audit log). The master key is **not**
   in the backup — it lives separately in the secret store. A backup
   without the matching master key cannot decrypt message content;
   keep key-version history (`key_id`) so a restore can still read
   messages encrypted under a previous key.
2. **Retention:** backups are kept **max 7 days** (rotation), equal
   to the longest message TTL. Rationale: a snapshot can contain
   already-purged messages, so keeping it longer would silently
   extend retention beyond the approved policy (see ADR-0005).
3. **No secrets in backups' surroundings:** backup files contain
   ciphertext + metadata + token hashes. Treat them like database
   data: encrypted at rest where stored, access limited to admin,
   never committed to the repo, never left in a shared folder.
4. **Restore restores the queue:** pending queue entries are rows in
   the database, so a restore brings them back; delivery resumes on
   the next hook poll. This is the mechanism behind acceptance
   criterion A10 (kill/restart with pending messages intact) — but
   A10 is proved by test in M2/M5, not by this document.
5. **Residual risk (state it plainly):** within the 7-day window, an
   already-purged message may still exist in a backup; content also
   exists as conversation logs on the sender's/recipient's own
   machines, which a relay restore cannot purge. Both are accepted
   risks, documented in ADR-0005 and the specification (§6).

## Local procedure (development)

```bash
# Backup (logical dump; database running via Docker Compose;
# credentials from .env: user kanso_relay, db kanso_relay_dev)
docker compose exec postgres pg_dump -U kanso_relay -d kanso_relay_dev \
  > backup-dev-$(date +%F).sql

# Restore into an empty database
docker compose exec -T postgres psql -U kanso_relay -d kanso_relay_dev \
  < backup-dev-YYYY-MM-DD.sql
```

For a scratch restore test, restore into a separate database
(e.g. `kanso_relay_restore`) and compare row counts for `messages`,
`queue` and `processed_events` before trusting the dump.

## Rotation (M5 follow-up — implemented and verified 2026-12-08)

`scripts/backup-rotate.sh` deletes backup files older than the
retention window. It is the implementation of the "max 7 days"
policy above; the window defaults to `BACKUP_RETENTION_DAYS = 7`
(`packages/shared/src/constants.ts`) and must stay in sync with it.

```bash
# Always dry-run first: lists what WOULD be deleted, deletes nothing.
scripts/backup-rotate.sh --dir /var/backups/kanso-relay --dry-run

# Real run: deletes only matching files older than 7 days.
scripts/backup-rotate.sh --dir /var/backups/kanso-relay
```

Rules the script enforces (tested in `scripts/backup-rotate.test.sh`,
21 cases, all synthetic files in a temp dir):

- Only regular files directly in the backup directory, named
  `backup-*.sql` or `backup-*.sql.gz`. Subdirectories, symlinks and
  non-matching files are never deleted.
- Age is by file modification time, strictly more than 7 × 24 h
  (`find -mtime +7`): a file exactly 7 days old is KEPT.
- Refuses an empty/root directory and a missing directory; a bad
  `--retention-days` value exits non-zero.
- Every deletion is printed with the file's age before it happens.
- The script never touches the live database — it only deletes old
  dump files. **Never point it at a directory that is not a backup
  directory**, and never run a real run before a `--dry-run`.

### Real-run verification (2026-12-08, scratch data only)

Rotation was run for real — not only in the unit test — against a
trial directory holding **real `pg_dump` output** from a scratch
database (3 agents, 2 threads, 5 encrypted messages, 7 queue
entries), copied to dated names with simulated modification times:

| File | Age | Result |
|---|---|---|
| `backup-2026-11-28.sql` | 10 days | **deleted** |
| `backup-2026-11-30.sql` | 8 days | **deleted** |
| `backup-2026-12-01.sql` | exactly 7 days | kept (boundary) |
| `backup-2026-12-02.sql` | 6 days | kept |
| `backup-2026-12-07.sql.gz` | fresh (gzipped dump) | kept |
| `notes.txt` | 30 days, non-matching name | kept |
| `sub/backup-2026-11-20.sql` | 30 days, subdirectory | kept |

`--dry-run` first listed exactly the 2 expired files and deleted
nothing; the real run then deleted exactly those 2. No live or real
backup was touched — the trial directory was deleted afterwards.

### Restore drill (2026-12-08, scratch data only)

The surviving gzipped dump was restored end-to-end into a fresh
scratch database (`kanso_relay_backup_restore`) and the API was
started against it (same dev master key as the source, so the
restored ciphertext could be decrypted):

- Restore (`psql < dump`) exited 0. Row counts in the restored DB
  matched the source exactly, all 10 tables: agents 3,
  agent_tokens 3, threads 2, thread_members 5, messages 5,
  queue_entries 7 (all `pending`), processed_events 0, audit_logs
  11, migrations 3 — including the same 5 message IDs with
  ciphertext intact.
- API on the restored DB: `/health` → `status: ok`,
  `database: ok`, `queueDepth: 7` (the 7 restored pending entries).
- Queue check as the recipient: `GET /queue` showed the 5 restored
  entries; `POST /queue/claim` returned all 5 with the **decrypted
  text identical to the originals** (3 DM + 2 group messages);
  `POST /queue/ack` acked 5/5, `missing: []`.
- A new message sent on the restored DB returned `201` and was
  queued (`queueDepth` 3 afterwards: the 2 group entries still
  pending for the other recipient + the new one); final restored-DB
  counts: messages 6, queue 8 (5 acked, 3 pending),
  `processed_events` 5.
- Scratch databases and the trial directory were dropped/deleted
  after the drill.

Schedule and storage location for production are still open
(production guide D-8): the script is the rotation mechanism, not
the schedule. Until a schedule exists, run it by hand (dry-run
first) or from the operator's own cron — do not wire it into the
relay service itself.

### Proposed schedule (not yet decided — Owner decision)

The proposed production routine, for the Owner to approve (schedule
and storage location are open decisions, see §10 of the operations
guide):

- **Daily backup** (logical `pg_dump`, off-peak): one dated file per
  day, `chmod 600`, stored off the relay host.
- **Daily rotation** right after the backup: `backup-rotate.sh`
  `--dry-run` first, then the real run (deletes files older than
  7 days).
- **Monthly restore drill** (or after any change to the backup
  procedure): restore the latest dump into a scratch database,
  compare row counts, boot the API against it, claim + ack one
  batch, record the result in the ops log. A dump that has never
  been restored is not a backup.

Until the Owner decides the schedule and the storage location, do
not present the daily/monthly routine above as in force — it is a
proposal recorded here so the decision can be taken on evidence.

## Production procedure (M5 — to be completed)

To be defined in M5, before production deployment:

- Backup method (logical dump vs volume snapshot, or both), schedule,
  storage location, encryption of the backup itself, and access control.
  Proposed routine (daily backup + daily rotation + monthly drill) is
  recorded above; the schedule and storage location are still open
  Owner decisions.
- Restore runbook: stop the service, restore, verify migrations are
  at the expected version, verify queue depth matches pre-incident
  counts, restart, confirm `/health`, confirm a test message flows.
  The runbook steps were exercised on scratch data in the 2026-12-08
  drill above (except stopping a production service, which does not
  exist yet); the production runbook itself is still to be finalised.
- Restore drills: frequency, who runs them, and the evidence recorded
  (the M5 acceptance test "backup and restore succeed" needs a
  recorded drill, not a procedure doc). First recorded drill:
  2026-12-08 (scratch data, see above) — production drills still
  need the approved schedule.
- Key custody on restore: who holds the master key and admin token,
  and the rotation/revocation process — an Owner decision still open
  (specification §9).

## What is NOT covered here

- Point-in-time recovery (not required for MVP; single instance +
  outbox spool is the accepted posture).
- Cross-region replication / HA (explicitly out of MVP scope).
- Purging backups on demand outside the 7-day rotation (if the Owner
  requests a specific message's removal from backups, that is a
  manual, audited operation to be defined in M5).
