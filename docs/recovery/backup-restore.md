# Backup and restore

Status: M1 — principles and local procedure. **Full verification
belongs to M5** (failure-recovery test, backup/restore acceptance
test, deployment and operations guides). Nothing in this file is a
claim that backup/restore has been tested in production.

## Principles

1. **What is backed up:** after M7, a complete backup is a paired set
   from one quiesced point in time:
   `backup-YYYY-MM-DD.sql` (PostgreSQL: agents, tokens [hashes only],
   threads, messages [ciphertext], queue, processed events, audit log,
   asset metadata), `backup-YYYY-MM-DD-assets.tar.gz` (the encrypted
   asset volume/directory), and `backup-YYYY-MM-DD-manifest.sha256`.
   A database-only backup is incomplete after M7. The message master key
   and asset key ring are **not** in the backup — they live separately
   in the secret store. A backup without the matching keys cannot decrypt
   message or asset content; keep key-version history (`key_id` and asset
   key ids) so a restore can still read older ciphertext.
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

Stop API writes first so the database dump and asset archive describe the
same point in time. For a host directory:

```bash
mkdir -p /var/backups/kanso-relay
scripts/backup-daily.sh \
  --dir /var/backups/kanso-relay \
  --asset-dir /data/assets \
  --dry-run
scripts/backup-daily.sh \
  --dir /var/backups/kanso-relay \
  --asset-dir /data/assets
cd /var/backups/kanso-relay
sha256sum -c backup-$(date +%F)-manifest.sha256
```

For the Docker trial volume, export the volume read-only into a host
directory first (adapt the volume name from `docker volume ls`; never use
`docker compose down -v`):

```bash
mkdir -p /var/backups/kanso-relay/asset-export
docker run --rm \
  -v kanso-relay-trial-assetdata:/data/assets:ro \
  -v /var/backups/kanso-relay/asset-export:/export \
  alpine:3.20 tar -czf /export/assets.tar.gz -C /data/assets .
```

Then archive that exported directory with `scripts/backup-assets.sh`, or
point `--asset-dir` at an extracted copy. The paired manifest is the
integrity record for the set; store all three files together, mode 600,
off the relay host, encrypted at rest where stored.

### Restore and drill (paired set)

1. Stop the API. Never restore DB or assets under a running writer.
2. Verify `sha256sum -c backup-YYYY-MM-DD-manifest.sha256`.
3. Restore the SQL dump into an empty/scratch database.
4. Extract `backup-YYYY-MM-DD-assets.tar.gz` into an empty scratch asset
   directory/volume. Do not merge it into a live volume.
5. Start the API against the scratch DB and scratch asset directory with
   the matching message/asset keys from the secret store.
6. Verify migrations, `/health`, row counts (`messages`, `queue_entries`,
   `processed_events`, `assets`, `message_assets`), then download one
   known asset through the authorised REST endpoint and compare its
   SHA-256 with the asset metadata. Also claim/ack one queued message.
7. Record date, backup set, counts, asset id/hash result and outcome in
   the ops log. Drop the scratch DB and asset directory after the drill.

Monthly, or after any backup-procedure change, run this drill. A paired
set that has never been restored together is not a backup.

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
  `backup-*.sql`, `backup-*.sql.gz`, `backup-*-assets.tar.gz` or
  `backup-*-manifest.sha256`. Subdirectories, symlinks and non-matching
  files are never deleted, so a paired set ages out together.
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

- **Daily backup** (logical `pg_dump` + encrypted asset archive +
  SHA-256 manifest, off-peak, API writes quiesced): one dated paired set
  per day, `chmod 600`, stored off the relay host.
- **Daily rotation** right after the backup: `backup-rotate.sh`
  `--dry-run` first, then the real run (deletes files older than
  7 days).
- **Monthly restore drill** (or after any change to the backup
  procedure): verify the manifest, restore the latest dump and asset
  archive into scratch DB/volume, compare row counts, boot the API
  against both, download and hash one asset, claim + ack one batch,
  record the result in the ops log. A paired set that has never been
  restored together is not a backup.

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
