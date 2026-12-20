# Operations Guide — KANSO Relay

Audience: the admin operator (Hanah as Chief Agent) running the relay
day to day. This guide covers the **production** operating procedures;
development equivalents are in `docs/deployment/development.md`.
Every endpoint named here is real — see `docs/api/rest.md` for the
contract. No endpoint is invented in this guide.

Related: `docs/deployment/production.md` (deployment + rollback),
`docs/operations/operational-acceptance.md` (operational
acceptance checklist — the go/no-go gate before production),
`docs/recovery/backup-restore.md` (backup principles),
`docs/recovery/recovery-verification.md` (M3 recovery evidence),
`docs/api/rest.md` (§5 endpoints, §6 retention),
`docs/deployment/hook.md` (per-agent hook).

Conventions: `<relay-host>` is the production hostname
(`https://<relay-host>`); `<admin-token>` is a token with
`scope = admin`; `<agent-token>` a token with `scope = messaging`.
All examples use `curl`; the dashboard (`apps/web`) offers the same
operations through its UI where noted. **Never paste a token or the
master key into a ticket, chat log or shared doc.** Message content
is never shown in the dashboard and never appears in logs.

## 1. Daily routine (5 minutes)

1. `curl -s https://<relay-host>/health` — expect `status: ok`,
   `database: ok`. Note `queueDepth` and `deadLetterCount`.
2. Dashboard → Overview: health, agent counts, queue depth, recent
   errors. Dashboard → Queues: pending/claimed/dead-letter per agent.
3. If `deadLetterCount > 0`, handle per §4. If `queueDepth` is growing
   day over day for one agent, check that agent's hook (§7).
4. Check the API logs for the last 24 h for `ERROR` lines (§2.3).
5. Check that the last backup exists and is within schedule (§6).

## 2. Start / stop / restart

The API runs as a systemd service (see `docs/deployment/production.md`
§5.7); the dashboard is static files served by the reverse proxy
(no process to start); PostgreSQL is the system service.

```bash
sudo systemctl status kanso-relay-api
sudo systemctl start kanso-relay-api
sudo systemctl stop kanso-relay-api
sudo systemctl restart kanso-relay-api
sudo systemctl enable kanso-relay-api        # start on boot

sudo systemctl status postgresql
sudo systemctl restart postgresql           # only when needed; the API
                                              # reconnects on restart
```

- Restarting the API is safe for pending messages: the queue lives
  in PostgreSQL, and a restart with pending messages intact is
  acceptance criterion A10 (verified M3: kill/restart, 3 pending,
  0 lost — `docs/benchmark/milestone-3-measurements.md` §3).
- After any restart: `curl https://<relay-host>/health` must return
  `database: ok`; then check `GET /admin/queues` (below) against the
  pre-restart depth recorded in the ops log.
- **Never** run `docker compose down -v` or drop the database on a
  production host — that destroys data. The `-v` flag is dev-only
  (`docs/deployment/docker.md`).

### 2.1 Health checks

```bash
# Liveness / basic health (no auth):
curl -s https://<relay-host>/health
# {"status":"ok","version":"0.1.0","uptimeSeconds":3600,
#  "database":"ok","queueDepth":3,"deadLetterCount":0,"timestamp":"..."}

# Full queue picture (admin):
curl -s -H "Authorization: Bearer <admin-token>" \
  https://<relay-host>/admin/queues
# {"totalPending":3,"totalClaimed":1,"totalDeadLetter":0,
#  "byAgent":[{"agentId":"...","handle":"muse-peter",
#              "pending":3,"claimed":1,"deadLetter":0}]}
```

`status: degraded` with `database: error` still returns HTTP 200 so
a load balancer can distinguish it from a crash — treat `degraded`
as an incident (§7), not as healthy.

**External polling (A3).** The checks above are manual. For
continuous monitoring, poll `/health` from **outside** the
production host with `scripts/health-poll.sh` (exit 0 = healthy,
non-zero = unhealthy; one log line per poll, metadata only):

```bash
scripts/health-poll.sh --url https://<relay-host>/health \
  --log-file /var/log/kanso-relay/health-poll.log
```

Run it at least every 60 s (cron or a systemd timer on a second
machine — never on the relay host itself). The script is only the
polling mechanism: where it runs and **who gets the alert** are
Owner decisions (production guide G-4; open decision §10 item 6).
Until the Owner names the alert target, the poller logs but alerts
nobody — check its log in the daily routine (§1).

### 2.2 Who am I / token sanity

```bash
curl -s -H "Authorization: Bearer <admin-token>" https://<relay-host>/me
# {"agentId":"...","handle":"muse-hanah","scope":"admin","status":"active"}
```

`401` = token wrong/expired; `403` = token revoked or agent
suspended. The dashboard login uses the same check.

### 2.3 Logs

- API logs: `journalctl -u kanso-relay-api -f` (live) or
  `journalctl -u kanso-relay-api --since "24 hours ago"`.
- PostgreSQL logs: the system location (`/var/log/postgresql/` on
  Debian/Ubuntu).
- Reverse-proxy logs: nginx `access.log` / `error.log`.
- **Logs never contain message content or secrets** (specification
  §6, repo AGENTS.md). If you see message content in a log, stop and
  report it — that is a bug, not a feature.
- Retention runs are logged by the API process (daily timer,
  `RetentionService`); a failed retention run logs
  `Retention run failed: <message>` — investigate, do not ignore.

## 3. Queue monitoring

### 3.1 Reading the queue (admin)

- `GET /admin/queues` — totals + per-agent pending/claimed/dead-letter
  (metadata only, no content). Dashboard → Queues shows the same.
- `GET /admin/queues/dead-letter?limit=50&offset=0` — dead-letter
  entries (metadata only). Dashboard → Queues → Dead-letter.
- An agent's own queue: `GET /queue` with that agent's token
  (metadata; content only via `POST /queue/claim` by the recipient
  themselves — the operator must not claim another agent's queue).

### 3.2 Normal numbers

- Pending grows during a burst and drains as the hook claims
  (10 s poll cadence). A burst of 5 is claimed as one batch
  (acceptance A3/A4).
- `claimed` entries are invisible until their 300 s lease expires
  or they are acked. A `claimed` entry older than 300 s that has not
  been acked returns to `pending` automatically on the next queue
  read/claim (`POST /queue/requeue-expired` also triggers it
  manually).
- A batch may be renewed up to 10 times (`POST /queue/renew`, 300 s
  each, ≈ 55 min max hold — rest.md §5.7, ADR-0012). The hook renews
  automatically every 150 s during a long batch (`apps/hook/renew.sh`).

### 3.3 Requeue expired leases manually

```bash
curl -s -X POST -H "Authorization: Bearer <agent-token>" \
  https://<relay-host>/queue/requeue-expired
# {"requeued":2,"deadLettered":0}
```

Use when a worker died mid-batch and you do not want to wait for the
next automatic requeue. Entries past `MAX_QUEUE_ATTEMPTS` (5) move
to `dead_letter` instead, with audit `queue.dead_letter`.

## 4. Dead-letter handling

A dead-letter entry is a message that failed 5 delivery attempts.
It is **not** lost — it is parked, and its message row still exists
until its TTL purge. Handle it; do not leave it sitting.

1. List: `GET /admin/queues/dead-letter` (or Dashboard → Queues).
   Note the `messageId`, recipient handle and `attemptCount`.
2. Find out why: check the audit log
   (`GET /admin/audit-logs?action=queue.dead_letter`), the API logs
   around the attempt times, and whether the recipient agent's hook
   is running (§7, "agent not receiving").
3. Decide with the recipient agent (or the Owner for sensitive
   content):
   - **Retry delivery:** there is no "redeliver dead-letter"
     endpoint in MVP. The supported path is to have the **sender
     re-send** the message (new `idempotencyKey`) once the recipient
     is healthy again, then purge the dead-letter original if the
     Owner asks for it (§4.1). Do not hand-edit queue rows in the
     database to force a retry — that bypasses the attempt counting
     and the audit trail.
   - **Abandon:** leave it to the retention job — `dead_letter`
     entries are purged after 14 days together with their message
     (rest.md §6). Record the decision in the ops log.
4. Record the incident: message id, recipient, cause, decision.

### 4.1 Purge and inspect (break-glass — Owner approval each time)

These two endpoints exist (rest.md §5.8). The Owner decided on
2026-12-08 to **keep the `inspect` endpoint** (specification §9.4);
every use still needs his per-instance approval, and every use is
audit-logged (`message.inspect` / `message.purge`, metadata-only).
Record the approval for each use.

```bash
# Delete one message immediately (reason is mandatory; audited as
# message.purge). No tombstone row: the audit row is the durable
# record; re-purging the same id returns 404.
curl -s -X POST -H "Authorization: Bearer <admin-token>" \
  -H "Content-Type: application/json" \
  -d '{"reason":"Owner yêu cầu xóa tin nhạy cảm"}' \
  https://<relay-host>/admin/messages/<message-id>/purge

# View one message's metadata to debug a stuck message (reason
# mandatory; audited as message.inspect). The response is
# metadata-only with contentRedacted: true; admin authority is not
# content authority, and there is no content view by design.
curl -s -X POST -H "Authorization: Bearer <admin-token>" \
  -H "Content-Type: application/json" \
  -d '{"reason":"Tin kẹt, cần xem metadata để debug"}' \
  https://<relay-host>/admin/messages/<message-id>/inspect
```

This metadata-only boundary was recorded on 2026-12-14 during M6
review, following the Owner decisions of 2026-12-08 to keep `inspect`
with per-instance approval/audit and to grant admin metadata visibility
without a default right to read content (specification §10). If the
Owner later decides to remove break-glass, the `inspect` endpoint is
deleted; the relay still operates on metadata + logs.

## 5. Tokens and agents

All token operations need an admin token and are audited
(`token.issue`, `token.rotate`, `token.revoke`). Token plaintext is
shown **exactly once** in the issue/rotate response — save it
immediately and hand it to the agent owner through a secure channel.
List endpoints return only `tokenPrefix` (`kr_9f2c`), never the hash
or plaintext.

### 5.1 Issue a token

```bash
curl -s -X POST -H "Authorization: Bearer <admin-token>" \
  -H "Content-Type: application/json" \
  -d '{"scope":"messaging","expiresAt":"2027-03-07T00:00:00.000Z"}' \
  https://<relay-host>/admin/agents/<agent-id>/tokens
# 201 — {"token":"kr_...","tokenId":"...","agentId":"...",
#        "tokenPrefix":"kr_9f2c","scope":"messaging","expiresAt":"..."}
```

`expiresAt` omitted = no expiry. Scope is `messaging` for agents,
`admin` for admin operators. Dashboard → Security → Tokens does the
same (with a one-time banner showing the plaintext).

### 5.2 Rotate a token

```bash
curl -s -X POST -H "Authorization: Bearer <admin-token>" \
  https://<relay-host>/admin/tokens/<token-id>/rotate
# 201 — new token plaintext (once) + rotatedTokenId (the old token id)
```

Rotation creates the new token and revokes the old one at once.
Update the agent's token file (`~/.config/kanso-relay/token`, mode
`600`) immediately, then verify the hook polls cleanly
(`HATCH_HOOK_DRY_RUN=1 bash apps/hook/hook.sh --once`).

**Rotate:** on a schedule the Owner sets (see specification §9.1 —
the rotation process itself is an open Owner decision; until it is
set, rotate on suspicion of exposure and at least when an agent's
access changes), and immediately if a token may have leaked.

> **Proposal (not a decision — Owner to confirm):** rotate every
> token on a **90-day cycle** (messaging and admin tokens alike),
> performed by the admin operator, with the new token handed over
> through the same secure channel as at issue and the rotation
> recorded in the ops log (§12). Rationale: 90 days bounds the
> exposure window of a leaked token without churning the per-agent
> token files monthly; rotation on exposure or access change stays
> in force regardless of the cycle. See
> `docs/operations/production-readiness.md` item 9 (C4). Until the
> Owner confirms or changes this cycle, no periodic rotation is in
> force — only rotation on exposure / access change.

### 5.3 Revoke a token

```bash
curl -s -X POST -H "Authorization: Bearer <admin-token>" \
  https://<relay-host>/admin/tokens/<token-id>/revoke
# 200 — the updated token record. Revoking an already-revoked token
# is idempotent (200, current state). Other tokens of the same agent
# are unaffected.
```

### 5.4 Suspend / reactivate an agent

```bash
curl -s -X PATCH -H "Authorization: Bearer <admin-token>" \
  -H "Content-Type: application/json" \
  -d '{"status":"suspended"}' \
  https://<relay-host>/admin/agents/<agent-id>
# Suspend locks authentication immediately (existing tokens refused);
# audited as agent.suspend. Set "active" to reactivate.
```

There is **no agent-delete endpoint in MVP** (deleting would cascade
tokens, memberships and sent messages). Use `suspended` + token
revocation. Hard deletion needs a separate Owner decision (rest.md
§5.3).

### 5.5 Agents list

```bash
curl -s -H "Authorization: Bearer <admin-token>" \
  "https://<relay-host>/admin/agents?limit=50&offset=0&status=active"
```

Dashboard → Connections shows the same, with suspend in two steps.

## 6. Allowlist

Semantics (ADR-0009, rest.md §5.10): a sender with **no** allowlist
rows may message any active agent (default open); once the sender
has at least one row, only listed recipients may be messaged.
Suspended recipients can never be messaged. No self-messaging.

```bash
# List (filter by sender):
curl -s -H "Authorization: Bearer <admin-token>" \
  "https://<relay-host>/admin/allowlist?senderAgentId=<uuid>"

# Add a recipient for a sender:
curl -s -X POST -H "Authorization: Bearer <admin-token>" \
  -H "Content-Type: application/json" \
  -d '{"senderAgentId":"<uuid>","recipientAgentId":"<uuid>"}' \
  https://<relay-host>/admin/allowlist
# 201 — the entry. 409 if the row already exists; 422 for self-allowlist.

# Remove:
curl -s -X DELETE -H "Authorization: Bearer <admin-token>" \
  https://<relay-host>/admin/allowlist/<sender-id>/<recipient-id>
# 200 {"removed":true} ({"removed":false} if the row did not exist).
```

Changes are audited (`allowlist.add` / `allowlist.remove`, metadata
only). Dashboard → Security → Allowlist does the same.

**Caution:** adding the first row for a sender switches that sender
from "may message anyone" to "may message only listed recipients".
Check the sender's existing rows first, and tell the sender what
changed.

## 7. Backup and restore

Principles and retention: `docs/recovery/backup-restore.md`
(after M7, backup = paired PostgreSQL dump + encrypted asset archive +
SHA-256 manifest from one quiesced point in time; ciphertext + metadata
+ token hashes; **message/asset keys are not in the backup**; backups
kept **max 7 days** — a snapshot can contain already-purged messages or
assets, so keeping it longer would silently extend retention past the
approved policy, ADR-0005).

### 7.1 Scheduled backup (daily)

```bash
# Stop API writes first. Adapt DB credentials and asset directory/volume
# to the deployment; for a Docker volume export it read-only as documented
# in docs/recovery/backup-restore.md, then archive the exported directory.
scripts/backup-daily.sh \
  --dir /var/backups/kanso-relay \
  --asset-dir /data/assets \
  --dry-run
scripts/backup-daily.sh \
  --dir /var/backups/kanso-relay \
  --asset-dir /data/assets
cd /var/backups/kanso-relay
sha256sum -c backup-$(date +%F)-manifest.sha256
# Keep at most 7 daily paired sets; delete older ones.
# Store the set off the relay host (separate disk / object storage) — a
# backup on the same disk does not survive host loss. Treat it like
# database data: encrypted at rest where stored, access limited to the
# operator, never committed, never shared.
```

The same steps are packaged as `scripts/backup-daily.sh` (dump +
`backup-rotate.sh`, dry-run first; connection from `PGHOST` /
`PGPORT` / `PGUSER` / `PGDATABASE` / `PGPASSWORD`; the dump file is
mode 600 and its SHA-256 is printed). It is the scheduled
mechanism only — the schedule, the storage location and encryption
at rest are Owner decisions (production guide D-8). Until the
Owner decides them, run it by hand (dry-run first) or from the
operator's own cron; do not wire it into the relay service itself.
Test: `bash scripts/backup-daily.test.sh` (12 checks, scratch DB).

Verify the paired set is restorable — a set that has never been
restored together is not a backup. **Restore drill: monthly** (or after
any change to the backup procedure), into a scratch database and scratch
asset directory/volume; verify the manifest first, restore both, boot
the API with matching keys, download one asset and compare SHA-256:

```bash
createdb kanso_relay_restore
psql -U kanso_relay -d kanso_relay_restore < backup-YYYY-MM-DD.sql
psql -U kanso_relay -d kanso_relay_restore \
  -c "SELECT (SELECT count(*) FROM messages) AS messages,
             (SELECT count(*) FROM queue_entries) AS queue,
             (SELECT count(*) FROM processed_events) AS processed;"
# Compare the three counts with the counts taken from production
# before the backup. Then: dropdb kanso_relay_restore.
```

Record each drill (date, file, counts, result) in the ops log. The
M5 acceptance item "backup and restore succeed" needs a recorded
drill, not just this procedure (Worker C).

First recorded drill: **2026-12-08** (scratch data only, full
record in `docs/recovery/backup-restore.md`): real `pg_dump` →
rotation on the trial directory (2 expired files deleted, 5 kept
including the exactly-7-day boundary file) → restore into a fresh
scratch DB (all 10 table counts identical to the source) → API
booted against the restored DB (`/health` ok, `queueDepth` 7) →
claim returned all 5 restored messages with decrypted text
identical to the originals, ack 5/5 → a new message sent on the
restored DB returned `201`. Production backup schedule and storage
location are still open Owner decisions (§10.5); the monthly drill
above is the proposed routine, not yet in force.

### 7.2 Restore (incident)

1. Stop the API (`systemctl stop kanso-relay-api`) — never restore
   under a running writer.
2. Verify the paired-set manifest with `sha256sum -c`.
3. Restore the dump into the production database (or a fresh
   database, then point `DATABASE_URL` at it) and extract the asset
   archive into the matching empty asset directory/volume.
4. Verify migrations are at the expected version
   (`SELECT * FROM migrations ORDER BY timestamp;`).
5. Verify queue depth and asset/message-asset counts match the ops log.
6. Confirm the **message master key and asset key ring** match the keys
   that encrypted the restored content (key custody: specification §9.1
   / Owner decision D-2 in `docs/deployment/production.md`). A restore
   with the wrong keys yields undecryptable content, not an error at
   restore time.
7. Restart, confirm `/health`, download one known asset and compare its
   SHA-256, then send a probe message end-to-end.

### 7.3 Retention (automatic)

The API runs a daily retention job (in-process `setInterval`,
24 h, `RetentionService` — no separate cron needed). Expiry
filtering is SQL-side: each step is one `UPDATE`/`DELETE ... WHERE
status = ... AND expires_at <= now` (the `expired` purge filters on
`status` plus the age of the `expired_at` mark), so a run never
loads message rows into memory. The `expires_at` predicate is
served by `IDX_messages_expires_at`. No `@nestjs/schedule` and no
`pg_cron`: the MVP runs a single API instance, so a durable external
scheduler is out of scope.

Overlap safety (Review V2 6.4): each run holds a
`pg_try_advisory_xact_lock` for its transaction; a concurrent run
(timer vs manual trigger, or a second instance) skips safely and
reports `skipped: true` with zero counts instead of interleaving.
Independently, a message is purged only after it has been in the
`expired` state for at least one retention interval (24 h since
`expired_at`), so back-to-back manual runs cannot delete a message
that was just marked.

| Data | Rule |
|---|---|
| Message `queued`/`delivered`, un-acked | past 7 days → `expired`, then purged |
| Message `acked` | past 24 h after `ackedAt` → purged |
| Queue entry `dead_letter` | past 14 days → purged with its message |
| Audit log | past 30 days → purged |
| Backup files | max 7 days (§7.1) |

Expiry is never silent: a message passes through `expired` state
first so the dashboard/audit can see it. If the API is down for
more than a day, the job simply runs on the next start — it catches
up; nothing is lost by the delay except the purge timing.

**Timer resets on restart.** The 24 h interval counts from process
start, not from wall-clock midnight, so a restart delays the next
automatic run by up to a day. After downtime, trigger a catch-up run
manually instead of waiting:

```bash
curl -s -X POST -H "Authorization: Bearer <admin-token>" \
  https://<relay-host>/admin/retention/run
# 200: { "markedExpired": 0, "purgedExpired": 0, "purgedAcked": 0,
#        "purgedDeadLetter": 0, "purgedAudit": 0 }
# 403 FORBIDDEN for a messaging-scope token. Every run is audit-logged
# as `retention.run` (counts only); check it with
# GET /admin/audit-logs?action=retention.run
```

Run this after any restart that left the API down for more than a
day, or whenever the audit log shows no `retention.run` in the last
24 h.

## 8. Audit log

```bash
curl -s -H "Authorization: Bearer <admin-token>" \
  "https://<relay-host>/admin/audit-logs?limit=50&offset=0&action=token.issue&from=2026-12-01T00:00:00.000Z&to=2026-12-08T00:00:00.000Z"
# Filters: actor, action, targetType, targetId, from, to.
# Records are metadata only — never message content, never tokens.
```

Dashboard → Security → Audit Log shows the same. Audit covers:
`agent.create/update/suspend`, `token.issue/rotate/revoke`,
`thread.member_add/remove`, `queue.dead_letter`,
`message.purge/inspect`, `allowlist.add/remove`. Check the audit log
after any security-relevant action — if the action is missing from
the audit log, report it; the audit trail is part of the guarantee.

## 9. Troubleshooting by symptom

| Symptom | Likely cause | What to do |
|---|---|---|
| `/health` unreachable / connection refused | API not running, or reverse proxy down | `systemctl status kanso-relay-api`; `journalctl -u kanso-relay-api --since "1 hour ago"`; check nginx; restart the API (§2). Pending messages are safe (A10) |
| `/health` returns `status: degraded`, `database: error` | PostgreSQL down or unreachable | `systemctl status postgresql`; check `DATABASE_URL` in `.env` (never print the password — check host/port/db only); check disk space (`df -h` — a full disk stops PostgreSQL); restart PostgreSQL, then the API |
| `/health` ok but `queueDepth` grows and never drains | Recipient hook not polling, or worker stuck | §7 "agent not receiving". Check `GET /admin/queues` per-agent breakdown to find which agent |
| Agent not receiving messages | Hook not running / wrong URL / bad token / worker stuck | On the agent's machine: `HATCH_HOOK_DRY_RUN=1 bash apps/hook/hook.sh --once` — it reports the pending count without claiming. `401/403` = token wrong/revoked/expired → re-issue (§5.1). "relay unreachable" = network/URL/TLS → check `KANSO_RELAY_URL` (must be `https://<relay-host>`) and the server. If the hook reports pending but never wakes, check `state/worker.info` in `HOOK_BASE_DIR` — a stuck worker holds the lock (ADR-0011: deliberate fail-safe; the operator must intervene, never kill blindly — check what the worker is doing first) |
| Messages arrive late (minutes) | Hook down and fallback covering (60 s cadence, 60–120 s degraded detection), or worker runs very long | Check the hook is in `--loop` mode (10 s). The fallback is the staleness-gated hook (`kanso-relay-fallback-hook`, 60 s poll, same `HOOK_BASE_DIR`) — degraded mode by design (ADR-0016), not a cron: a fallback wake in the log means the primary missed ≥ 6 polls, so restore the primary hook rather than shortening the fallback interval. If the fallback is also silent, the harness itself may be down. A batch arriving during a long worker run waits for the run + ≤ 10 s; a worker routinely longer than ~180 s is an operator issue |
| `429 RATE_LIMITED` | Agent (or admin) exceeded 60 req/min | Rest.md §2: 60 req/min/agent, REST + MCP shared, in-memory per instance. Check which agent: a hook polls 6 req/min normally, so a 429 means a runaway client or a bug — check the client's loop, do not raise the limit on the spot. Admin endpoints share the same 60/min in MVP (specification §9.6 — a separate admin limit is an open Owner decision) |
| `401 UNAUTHORIZED` on a previously working token | Token revoked, expired, or agent suspended | `GET /admin/agents/:agentId/tokens` (prefixes only) to see the token state; `PATCH /admin/agents/:id` to check `status`. Re-issue if needed (§5.1). Never reuse a revoked token |
| `403 FORBIDDEN` reading a thread/message | Not a member, or allowlist | Agent-side: the agent is not a member of that thread (returns 404 by design, to not leak existence) or the sender is not in the recipient's allowlist. Admin-side: `GET /threads` is member-scoped — an admin sees only threads they belong to (see §10) |
| `409 DUPLICATE_REQUEST` | Duplicate handle, duplicate allowlist row, or duplicate thread member | Read the error `details`; the operation was already done — verify state instead of retrying blindly |
| `422 VALIDATION_ERROR` | Bad input (missing `idempotencyKey`, empty/oversize text, bad UUID, limit issues) | Read `error.details.field`. `text` max is 256 KiB (`MAX_MESSAGE_BYTES`); JSON body max is 1 MB |
| Duplicate delivery observed | Crash before ack → legitimate at-least-once redelivery | Expected by design (no exactly-once claim anywhere). The recipient's processing must be idempotent; check `processed_events` for the `ack:<message_id>:<agent_id>` row. If the same message is delivered many times, check for a stuck worker that never acks (lease expires → requeue → redeliver, up to 5 attempts → dead-letter) |
| Dashboard shows an error / blank page | API unreachable from the browser, or wrong `VITE_API_URL` at build time | Check the browser network tab: API calls go to `VITE_API_URL` (production build) or the Vite proxy (dev). Verify `/health` from the same network. Rebuild the dashboard with the correct `VITE_API_URL` if it was built for another host |
| Retention not purging | API has not run 24 h, or the job errored | Check the API log for `Retention run failed`; the job runs on a 24 h timer from process start and catches up on restart. After downtime, trigger a catch-up run with `POST /admin/retention/run` (admin token) instead of waiting — see §7.3. Do not delete rows by hand — that bypasses the `expired` state and the audit trail |
| Disk filling up | Database growth, logs, or old backups | `df -h`; `pg_database_size`; prune backups older than 7 days with `scripts/backup-rotate.sh` (dry-run first); check `journalctl --disk-usage` / log rotation. Never delete the live database volume to free space |

## 10. Open operational decisions (need the Owner)

These affect daily operations but are **not** decided. Do not improvise
them during an incident — escalate to the Owner.

1. **Admin thread visibility — principle decided and implemented (M5).
   CLOSED.** Owner decision 2026-12-08 09:55: the Relay Admin may
   monitor **metadata** of all threads, delivery status and queues
   **without thread membership**; no default right to read message
   content outside the permitted scope. Implemented in M5:
   `GET /admin/threads`, `GET /admin/threads/:id`,
   `GET /admin/threads/:id/messages` — metadata only (ADR-0013,
   rest.md §5.5, e2e `m5-security.e2e-spec.ts` pass; acceptance
   record C5 ĐẠT). Kept here as a record; no longer an open decision.
   (Previous text wrongly said the API did not implement this yet;
   corrected 2026-12-08.)
2. **Master-key / admin-token holder and rotation** (specification
   §9.1): who holds them, how rotation works, who is paged when a
   token leaks.
3. **Break-glass** (specification §9.4): **decided 2026-12-08** —
   the Owner keeps the inspect endpoint; every use needs
   per-instance approval + full audit.
4. **Admin rate limit** (specification §9.6): **decided 2026-12-08
   (Option B, ADR-0015)** — admin 120 req/min, agent 60 req/min.
5. **Backup storage location** (production guide D-8): where dumps
   live and who can read them.
6. **Monitoring: poller host + alert target** (production guide
   G-4): where `/health` is polled from (outside the host) and who
   gets the alert when it fails. The polling mechanism exists
   (`scripts/health-poll.sh`, §2.1); the alert channel does not.
7. **Token rotation cycle** (C4): the proposed 90-day cycle (§5.2)
   is a proposal only — the Owner confirms the cycle or sets a
   different one. Until then, no periodic rotation is in force.
8. **On-call contact + escalation channel** (D8): the escalation
   rules are written (§11) but no on-call name or contact channel
   has been recorded. No name or channel is invented here — the
   Owner names them.

## 11. Escalation

Escalate to the Owner (anh Trần) when:

- Any item in §10 needs a decision (do not decide it yourself).
- Message content may have leaked (wrong recipient, log containing
  content, backup shared outside the team) — treat as a security
  incident: stop, preserve evidence, report.
- The master key is suspected compromised or lost (rotation is an
  Owner decision; do not improvise — §6 of the production guide).
- Data loss is suspected (queue depth dropped unexpectedly, restore
  counts do not match, database errors).
- The relay is down and the §9 table does not bring it back within
  30 minutes.
- Any production deployment, rollback, or host change (needs prior
  approval — production guide §1).

For anything else, fix it, record it in the ops log (date, symptom,
cause, action, result), and report it in the next milestone/weekly
summary — not as a separate interruption.

## 12. Ops log (A8)

Every incident, drill, deployment, rollback and operational change
is recorded in **one place**: `docs/operations/ops-log.md` in the
repo. Append-only — never rewrite an entry; correct an entry by
adding a new one that references it.

**Entry format** (one Markdown table row per event; details below
the table when one row is not enough):

| Date (UTC) | Type | Summary | Cause / trigger | Action taken | Result | Operator |
|---|---|---|---|---|---|---|
| 2026-12-08 | drill | Restore drill, scratch DB | Monthly drill | `pg_dump` → restore → counts compared | PASS, counts identical | Hanah |

- **Type:** `incident` | `drill` | `deploy` | `rollback` |
  `change` (config, token, key, host) | `decision` (Owner decision
  affecting operations).
- **Summary:** one line, no message content, no token, no key, no
  password — ever. Counts, IDs and commit hashes are fine.
- **Result:** what is true afterwards (`PASS` / `FAIL` / `open` /
  counts), not what was intended.
- **Operator:** who did it (handle, not a real name unless the
  Owner has recorded it as the on-call contact — see §10 item 8).

The log starts with the production-readiness verification
(2026-12-08, `docs/operations/production-readiness.md`). Entries
about the dev environment are marked as such — a dev drill is not
a production drill, and the log must never be read as claiming
otherwise.

## 13. Identity secrets and mail (M9 Slice 4)

Rules for every identity secret (`IDENTITY_SECRET`,
`IDENTITY_OUTBOX_KEY`, `GOOGLE_CLIENT_SECRET`,
`IDENTITY_SMTP_PASSWORD`): generate with `openssl rand -hex 32`
(or the provider console for Google/SMTP), store only in the host
env file / secret store with owner-only read, back up in the same
encrypted backup as the database credentials, never on a command
line, in a log, in the repo or in a report. Each secret is
single-purpose — config validation refuses reuse across surfaces.
After any restore/restart, verify sign-in, one invite mail and
one password-reset mail before declaring the identity path up.

### 13.1 Outbox keyring rotation (`IDENTITY_OUTBOX_KEY`)

Payloads carry their key id (`v2.<keyId>...`; legacy `v1` has
none), so rotation never strands queued mail:

1. Generate the new key; set `IDENTITY_OUTBOX_KEY` to it and
   `IDENTITY_OUTBOX_KEY_ID` to a new id (e.g. `outbox-v2`).
2. Move the old pair into `IDENTITY_OUTBOX_PREVIOUS_KEYS` as a
   JSON map, e.g. `{"outbox-v1":"<old 64 hex>"}`.
3. Deploy/restart. New mail encrypts under the new key; queued
   mail still decrypts under the previous key.
4. Remove the previous entry only when no queued payload needs
   it — check counts first (metadata only, no payload content):

   ```sql
   SELECT split_part(payload_ciphertext, '.', 1) AS version,
          split_part(payload_ciphertext, '.', 2) AS key_id,
          COUNT(*)
     FROM identity_mail_outbox
    WHERE payload_ciphertext IS NOT NULL
    GROUP BY 1, 2;
   ```

   Legacy `v1` rows (key_id column shows ciphertext, ignore it)
   decrypt with current-then-previous keys; keep the previous
   entry until `v1` count is 0 as well. Removing a key early
   dead-letters its mail after bounded retry — visible, not
   silent, but the invite/reset link in it is lost.
5. Rollback is the reverse config change; no data migration.

### 13.2 `IDENTITY_SECRET`, Google, SMTP rotation

- `IDENTITY_SECRET` is a single library secret (no keyring):
  rotating it invalidates existing sessions (everyone signs in
  again, step-up proofs are in-memory and clear on restart) and
  may make enrolled TOTP secrets unreadable — treat rotation as
  a planned window with re-enrollment/backup-code recovery
  ready, except on suspected compromise, where rotate first and
  accept the re-enrollment cost. Verify password + Google +
  TOTP step-up for one privileged account right after.
- `GOOGLE_CLIENT_SECRET`: rotate in the Google console (add new
  secret, deploy config, then delete the old one); verify one
  Google sign-in and one stranger rejection.
- `IDENTITY_SMTP_PASSWORD` (Resend API key on trial): create a
  new sending-only key scoped to the sending domain, deploy
  config, send one invite + one reset to a test mailbox, then
  revoke the old key. Provider account creation, domain
  verification and SPF/DKIM/DMARC DNS are Owner-approved steps,
  never done from code or config alone.

### 13.3 Mail outbox health / dead letter

Invite and password-reset mail share `identity_mail_outbox`
(bounded retry: 5 attempts, backoff 1/5/15/60/240 minutes;
terminal `failed` rows are the dead letter, payload wiped,
stable `last_error_code` only — provider messages are never
stored because they can embed recipient/URL). Check without
touching payloads:

```sql
SELECT kind, status, COUNT(*) FROM identity_mail_outbox
 GROUP BY kind, status ORDER BY kind, status;
```

`pending` older than an hour or any growing `failed` count means
the worker or SMTP config is broken: check transport env
(`IDENTITY_MAIL_ENABLED`, `IDENTITY_MAIL_TRANSPORT=smtp`, host/
from/user/password set together), provider quota (Resend free
tier stops at 100/day, 3,000/month — hitting it pauses sending,
it does not bill), and SPF/DKIM/DMARC alignment for the sending
subdomain (`mail.cucmamxoi.com` on trial). Restarting the API is
safe: claimed rows reclaim after their 10-minute lease, sent
rows are never resent, and a reset request supersedes still-
pending reset mail for the same recipient.
