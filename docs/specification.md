# KANSO Relay — Functional Specification (MVP)

Status: **M1 — Foundation**. This document specifies the MVP. It is the
normative functional reference for Milestones M2–M5. Where it conflicts with
the earlier build-new design report
(`kanso-relay-build-design.md`, which recommended Python + SQLite + Fly.io),
the **approved project record governs**: TypeScript + NestJS + PostgreSQL
(see `docs/adr/0002-typescript-nestjs-postgresql.md`). The design report
remains a reference for queue/lease/batch/dedup semantics, not for stack.

Sources: project approval record
`~/workspace/knowledge/governance/kanso-relay-project-approval.md`
(2026-12-07, APPROVED — AUTONOMOUS EXECUTION); build-new design
`~/workspace/knowledge/governance/kanso-relay-build-design.md` and
`~/workspace/operations/agent-state/kanso-relay-design/DESIGN.md`,
`STORAGE.md`. Verified PoC claims in this document cite their PoC phase
explicitly and are not extrapolated beyond what was measured.

## 1. Purpose and scope

KANSO Relay is independent AI-agent communication infrastructure for the
KANSO Plant ecosystem. It is a mailbox + message queue + worker-wake
mechanism. It is **not** a management system (see §7).

MVP users (initial team): Hanah (Chief Agent, admin), Peter, Ethan.
The relay must support additional agents later without a redesign.

### 1.1 In scope (MVP)

- Core messaging: direct (DM) and group messages, per-agent mailboxes,
  message queue, message IDs, idempotency keys, batch processing, claim and
  lease renewal, acknowledgement, retry and requeue, deduplication,
  dead-letter queue, sender-side local outbox, delivery-status tracking.
- Authentication and authorisation: per-agent identity, per-agent tokens
  (rotatable, revocable), allowlist, scoped permissions, mailbox isolation,
  rate limiting, audit log, admin access control. No single shared token.
- Native wake mechanism: Bash native hook, polling the queue every 10 s,
  waking a worker only when a real event exists, batching pending events,
  suppressing duplicate wakes, handling a busy worker, recovery, and a
  polling fallback.
- Web dashboard (specified in M1, **built in M4**): system overview,
  connections and status, DM and group messages (metadata by default),
  communication history per retention policy, delivery status, pending
  queue, retry/error/dead-letter views, token and access management,
  audit log, system health. Modern, minimal, responsive.

### 1.2 Out of scope (MVP)

E2EE (phase 2), file attachments, editing/deleting messages (except admin
purge), content search, presence, multi-region HA, automatic content
moderation, WebSocket push (see §5.3), pairing handshake (replaced by
admin-managed allowlist).

## 2. Actors and identities

| Actor | Role |
|---|---|
| Agent (Hanah, Peter, Ethan, later agents) | Sends/receives messages via MCP and REST; owns one mailbox. |
| Admin (Hanah as Chief Agent) | Manages agents, tokens, allowlist; views dashboard and audit log; approves purge. |
| Owner (anh Trần) | Highest authority over infrastructure, source, data and master key; approves production deployment and any future, separately designed content-access mechanism. Admin authority itself is not content authority. |

Each agent has a unique `handle` (e.g. `hanah`, `peter`, `ethan`).
Identity is per connection; a token belongs to exactly one agent.

## 3. Functional requirements

### 3.1 Core messaging

- **FR-M1 — Send DM.** An authenticated agent sends a text message to one
  other agent. The relay validates auth, allowlist, and idempotency key,
  encrypts the body (AES-256-GCM, see §6), stores one message row, creates
  one queue entry for the recipient, and returns
  `{message_id, status: "queued"}` (or `"duplicate"`, see FR-M6).
- **FR-M2 — Send group message.** Sending to a group thread creates one
  message row and one queue entry per member. A non-member cannot read the
  message (server-side membership check). A thread is a DM (2 members) or a
  group (N members), created implicitly on first message; no thread
  fork/reply-tree in MVP.
- **FR-M3 — Inbox pull.** An agent pulls its own unread messages via MCP
  `inbox` (cursor `seq`, `limit`) or REST queue endpoints. It receives only
  its own messages, decrypted by the relay for that recipient.
- **FR-M4 — Claim / lease.** The recipient's hook claims all pending
  entries as one batch (`batch_id`, `event_ids`, `count`). Lease is 300 s.
  Claimed entries are invisible to other claims until the lease expires.
  Lease renewal (heartbeat) is supported so a long-running worker does not
  lose its batch. Expired leases return entries to `pending` automatically
  on the next queue read/claim (and via an explicit requeue endpoint).
  Lease length 300 s follows PoC phase 2, where the lease was fixed from
  90 s to 300 s after testing.
- **FR-M5 — Acknowledge.** The worker acknowledges a batch after processing
  (`batch_id` + `event_ids`). Ack is idempotent: the first ack records the
  event in the processed registry; a repeat ack returns `missing` and does
  not create a duplicate registry row.
- **FR-M6 — Deduplication.** `idempotency_key` (client-generated UUID) is
  required on send. Re-sending the same key returns `duplicate` and stores
  no second message. A `processed_events` registry records processed
  event IDs per agent so re-delivery does not re-apply a business effect
  within the tested scope.
- **FR-M7 — Retry / requeue.** A message not acked before its lease expires
  is requeued. After 5 failed attempts it moves to the dead-letter queue
  (DLQ). Retry uses the queue engine; no silent loss.
- **FR-M8 — Dead-letter queue.** Dead-lettered messages are retained 14
  days, visible to admin (metadata only) in the dashboard, and can be
  inspected/requeued only through an admin action with audit logging.
- **FR-M9 — Delivery status.** Every message has a visible status
  (`queued`, `claimed`, `acked`, `dead`, `purged`, `expired`) and every
  queue entry tracks `attempts`, `claimed_at`, `lease_expires_at`.
- **FR-M10 — Sender-side outbox.** When the relay is unreachable, the
  sender spools the message to a local outbox file, retries with backoff,
  and drains it when the relay recovers. Delivery is at-least-once
  with idempotent processing: the idempotency key deduplicates stored
  sends, and recipients must handle redelivery idempotently.
- **FR-M11 — Message limits.** MVP body limit: 64 KB per message
  (from the design report). Larger bodies are rejected, not truncated.
- **FR-M12 — Expiry.** An un-acked message that passes its TTL is not
  silently deleted: it gets an explicit `expired` status and an admin-visible
  warning (see §6.2). Expired/acked content is purged per retention policy.

### 3.2 Authentication and authorisation

- **FR-A1 — Per-agent tokens.** Token format `kr_` + 32 random bytes.
  Only the SHA-256 hash is stored. Plaintext is shown once, at issuance.
- **FR-A2 — Revocation and rotation.** Revocation is immediate and
  per-agent (does not affect other agents). Tokens rotate every 90 days
  or immediately on suspected compromise.
- **FR-A3 — Allowlist.** Whether A may message B / group G is decided by
  an admin-managed allowlist. Default: team members may message each other;
  changes are admin-only. There is no two-sided pairing handshake in MVP.
- **FR-A4 — Mailbox isolation.** Agent A cannot read, claim or ack agent
  B's queue, and cannot read a group it is not a member of. Violations
  return 403 and leak no content.
- **FR-A5 — Admin token.** A separate admin token (held only by Owner and
  Hanah) authorises admin REST endpoints and the dashboard. It is rotated
  every 90 days and is never usable as an agent token.
- **FR-A6 — Rate limiting.** 60 requests/minute per agent (enough for a
  10 s poll plus sends; excess returns 429). Admin endpoints have their own
  limit, defined in the API contract.
- **FR-A7 — Audit log.** Every admin action and every auth failure that
  matters (revocation, allowlist change, purge, metadata-only break-glass inspection,
  token issuance) is recorded as metadata only (no message content, no
  secret) and retained 30 days.

### 3.3 Native wake mechanism

- **FR-W1 — Poll, don't push.** The recipient's Bash hook polls its queue
  every 10 s. It makes no AI model call. When the queue is empty it does
  nothing and wakes no worker.
- **FR-W2 — Batch wake.** All pending events at poll time are claimed as
  one batch and wake the worker exactly once per batch.
- **FR-W3 — Duplicate suppression.** A re-delivered event ID already seen
  is suppressed, not woken again.
- **FR-W4 — Busy worker.** If the previous worker is still running when
  the next batch is ready, the wake is queued/serialised rather than
  starting a concurrent duplicate worker for the same agent. (PoC phase 1
  observed a 26.43 s wake delay on the third event while the previous
  worker was still running; the exact serialisation behaviour is to be
  verified in M3 — see §8.)
- **FR-W5 — Recovery.** After a hook/VM restart, pending queue entries
  survive (they live in PostgreSQL, not in hook memory) and are delivered
  on the next poll. Recovery after restart and after VM replacement is a
  formal acceptance test (M5), because PoC phase 1 explicitly did **not**
  verify recovery after restart.
- **FR-W6 — Fallback polling.** If the hook mechanism is unavailable, a
  periodic poll (cron-style, interval to be confirmed in M3) remains as a
  fallback so a failure only increases latency, never loses messages.

### 3.4 Web dashboard (specified now, built in M4)

- **FR-D1 — Overview:** system health, total queue depth, DLQ count.
- **FR-D2 — Connections:** agents, token status, allowlist, per-agent
  queue depth and status.
- **FR-D3 — Messages:** DM and group conversations, delivery status,
  history within the retention policy. Default view is **metadata only**.
- **FR-D4 — Operations:** pending queue, retry/error/DLQ views, token and
  access management, audit log (metadata only).
- **FR-D5 — Break-glass metadata inspection:** a separate admin endpoint
  (`POST /admin/messages/:id/inspect`, admin token + mandatory reason) for
  incident debugging only. Each use requires Owner approval per instance and
  is audit-logged (who, which message, when, why). The response is
  metadata-only with `contentRedacted: true`; it MUST NOT decrypt or return
  `text`, `parts`, `extensions`, or any other message content. Admin
  authority is operational authority, not content authority. No bulk-view
  button and no content view exist in the normal dashboard. Any future
  content-access mechanism requires a separate Owner decision, design,
  security review, and audit contract; it must not be added by widening this
  endpoint implicitly.
- **FR-D6 — UX:** modern, minimal, responsive; consistent design system
  (typography, spacing, colour tokens, components, interaction states).
  No excessive cards, colours or decorative elements. No SSR/SEO
  requirement (admin app).

## 4. Interfaces (summary; contract owned by M1 API work)

- REST (hook + dashboard): `GET /health`; `GET /queue/<agent>`;
  `POST /queue/<agent>/claim`; `POST /queue/<agent>/ack`;
  `POST /queue/<agent>/requeue-expired`; `GET/POST /admin/agents`;
  `GET /admin/queues`; `GET /admin/audit`; `POST /admin/purge`;
  `POST /admin/messages/:id/inspect` (metadata-only break-glass, §3.4). Auth: Bearer per-agent
  token, or admin token for `/admin/*`. Wrong/revoked/other-agent token
  → 403. Full contract: `docs/api/` (M1 deliverable, owned outside
  this specification file).
- MCP (agent workers): Streamable HTTP, `POST /mcp`, Bearer per-agent
  token. Tools: `whoami`, `send_message` (params `to`, `text`,
  `idempotency_key` — required), `inbox` (cursor `seq`, `limit`),
  `ack` (`batch_id` + `event_ids`), `list_agents`. No admin tool in MCP;
  administration is REST + dashboard only.
- **WebSocket is NOT used in M1** (see ADR-0008). Agents pull via the
  10 s hook poll. Push is a post-MVP optimisation, not an MVP requirement.

## 5. Non-functional requirements

- **NFR-1 Latency (acceptance targets, M3/M5 to measure):** median
  send → worker-start ≤ 30 s, p95 ≤ 60 s when not congested; burst of
  5 messages in ~1 s → worker starts ≤ 180 s for the last message.
  These thresholds come from the design report (§7) and are grounded in
  PoC measurements: PoC phase 1 measured event → worker-start 9.7–44.6 s
  (3 simulated events); PoC phase 2 measured 9.4–16.8 s unblocked and up
  to ~101 s when the previous worker was still busy (simulated data).
  They are targets to verify, not results already achieved.
- **NFR-2 Idle cost:** 0 AI worker turns and 0 token consumption while
  the inbox is empty. PoC phase 1 verified this for the hook mechanism:
  21 live polls, all silent, 0 wakes, each poll 25–49 ms of Bash only
  (simulated events, local queue files — not the production relay).
- **NFR-3 Reliability:** no message lost and no duplicate business effect
  within the acceptance test suite (see §8). The relay does **not** claim
  exactly-once delivery end-to-end; it claims at-least-once delivery with
  idempotent processing (see `ARCHITECTURE.md` §5).
- **NFR-4 Security:** TLS 1.2+ in transit; AES-256-GCM at rest; master
  key stored separately from the database; no secret or message content
  in application logs, audit log, dashboard (by default) or repository.
- **NFR-5 Availability (MVP):** single instance + sender outbox spool +
  backup snapshot is the accepted MVP posture. No HA, Redis, Kubernetes
  or microservices in MVP (approved decision; re-evaluate only on proven
  need).
- **NFR-6 Operability:** health endpoint, queue-depth metrics, DLQ and
  audit visibility, daily purge job, backup/restore procedure
  (`docs/recovery/backup-restore.md`).
- **NFR-7 Testability:** every acceptance criterion in §8 must be
  runnable with simulated data before any real agent is connected, as
  the PoCs were.

## 6. Security and storage

### 6.1 Encryption

- Content at rest: AES-256-GCM, 32-byte relay master key, per-message
  random nonce, `key_id` recorded per message for rotation. Master key
  lives in the hosting secret store, never in the repo. Key rotation every
  90 days or on suspected compromise; old keys are kept only until no
  message still uses them, then destroyed. No plaintext content column.
- E2EE is phase 2, not MVP. The schema separates `body_ciphertext` +
  `key_id` from metadata so the encryption layer can change later without
  changing queue/ack/dedup semantics.

### 6.2 Retention (TTL)

| Data | TTL |
|---|---|
| Un-acked message | 7 days, then `expired` + purge |
| Acked message | 24 hours after ack, then purge |
| Dead-letter message | 14 days |
| Audit log (metadata only) | 30 days |
| Backup snapshot | max 7 days (rotation; equals the longest message TTL) |

Purge is a real delete (row removed), run daily. Expired un-acked messages
get an explicit status and admin warning — never silent deletion.
Backups may contain already-purged messages within the 7-day window;
that residual risk is accepted and documented in
`docs/adr/0005-aes256gcm-storage-retention.md` and
`docs/recovery/backup-restore.md`.

### 6.3 Access matrix

| Subject | Metadata | Content | Token/secret |
|---|---|---|---|
| Recipient agent | Own messages only | Own messages only | Own token only |
| Sender agent | Messages it sent | Messages it sent | Own token only |
| Other agent | None | None | None |
| Admin (Hanah, dashboard) | All (operations) | None through admin surfaces; inspect is metadata-only (§3.4) | Issue/revoke agent tokens; never sees plaintext after issuance |
| Owner | All | No content through admin inspect; any future content access needs a separate approved mechanism | Holds master key + root admin token |
| Hosting provider / DB thief | Operational metadata only | No (needs master key) | Tokens stored as SHA-256 hashes only |

Message content also exists as conversation logs/memory on the sender's
and recipient's own machines; that copy is governed by team memory rules,
not by this relay policy, and is out of scope for relay purge.

## 7. System boundaries

KANSO Relay **does**: transport messages, mailboxes, queue, dedup/retry/
ack, transport auth + authorisation, worker wake via hook, dashboard
monitoring, metadata audit log, TTL purge.

KANSO Relay **does not**: agent registry/profiles/roles, onboarding,
training or capability assessment, task lifecycle, knowledge management /
Single Writer / GitHub sync, role or handover decisions, per-agent token
quota management, or content decisions (the relay does not understand,
classify or moderate message content; messaging policy is decided by
Hanah/Owner and only enforced by the relay).

## 8. Acceptance criteria — mapping to milestones

The 14 criteria below are taken verbatim in substance from the design
report (§7) and the approval record. **M1 covers only the foundation
column**: specification, architecture, ADRs, schema, API contract,
repository structure, dev environment, testing infrastructure, CI.
Passing a criterion requires its milestone's implementation **and** a
recorded test run; M1 alone passes none of them.

| # | Criterion (threshold) | Proved in | M1 foundation contribution |
|---|---|---|---|
| A1 | 0 wakes in 10 min with empty inbox | M3 | Hook spec (§3.3), test strategy |
| A2 | Send → worker-start median ≤ 30 s, p95 ≤ 60 s (uncongested) | M3/M5 | Latency target NFR-1; hook poll 10 s |
| A3 | Burst 5 in 1 s → worker starts ≤ 180 s (last msg) | M3 | Batch spec FR-W2/W4 |
| A4 | Burst 5 in ~1 s → exactly 1 wake | M3 | Batch claim FR-M4/FR-W2 |
| A5 | Same `idempotency_key` ×3 → 1 stored message, 2× `duplicate` | M2 | Dedup FR-M6, schema unique key |
| A6 | 12 unique messages → each processed exactly once (effect), 0 lost, 0 duplicate | M2/M3 | Processed registry FR-M5/M6 |
| A7 | Crash before ack → requeue after lease, re-delivered with exactly one effect | M2/M3 | Lease/retry FR-M4/M7 |
| A8 | Ack same batch twice → 2nd returns `missing`, registry gains no duplicate row | M2 | Idempotent ack FR-M5 |
| A9 | Wrong/revoked/other-agent token → 403; non-member group read → 404; no content leaked | M2 | Auth FR-A1–A5 |
| A10 | Kill/restart relay with pending messages → pending intact, no loss | M2/M5 | PostgreSQL persistence; recovery test |
| A11 | Retention purge matches TTL (checked directly in DB; test env may use shortened TTL) | M2/M5 | Retention §6.2, purge job spec |
| A12 | 1 group message to 3 members → each receives exactly once; non-member cannot read | M2 | Group FR-M2 |
| A13 | Relay down → send 3, relay back → all 3 delivered exactly once | M3 | Outbox FR-M10 |
| A14 | Dashboard shows queues/DLQ/metrics/audit with no content leaked on any screen | M4 | Dashboard spec §3.4, metadata-only default |

No criterion may be lowered to declare completion. Every result needs
test evidence (see `docs/testing/strategy.md`).

## 9. Open points (not decided in M1)

1. Hosting account, master-key holder and admin-token holder, and the
   rotation/revocation process — Owner decision pending (approval record).
   M1 assumes: Owner holds the master key and root admin token; Hanah is
   admin operator. Confirm before M5 deployment.
2. Exact serialisation of wakes when the previous worker is still running
   (FR-W4) — PoC phase 1 observed queueing; verify and specify in M3.
   **Decided in M3 (ADR-0011):** synchronous wake + whole-cycle flock
   on `state/worker.lock` + defer the claim while a worker runs; no
   local pending queue; local seen TTL 240 s (< 300 s lease).
3. Fallback polling interval (FR-W6) — to be confirmed in M3.
   **Decided in M3 (ADR-0011): 60 seconds** (cron `* * * * *` running
   `hook.sh --once` with the same `HOOK_BASE_DIR` as the hook).
   **Re-decided 2026-12-08 (ADR-0016):** the cron was never
   registered and could not have woken a worker anyway; the
   cron-worker proposal (a cron turn doing the worker's job) was
   rejected because a 60 s Muse cron burns one agent turn per tick
   even with an empty inbox. The fallback is a second harness-polled
   hook definition (`kanso-relay-fallback-hook`, 60 s poll) running
   the same `hook.sh` in fallback mode (`HOOK_FALLBACK_MODE=1`):
   it acts only when the oldest pending entry is older than 60 s
   (the primary polls every 10 s, so 60 s means ≥ 6 missed polls);
   degraded detection latency is 60–120 s. Harness-down remains
   uncovered (nothing outside the harness can spawn a worker).
4. Whether the Owner wants the break-glass endpoint at all (§3.4) —
   confirm before M2 implements it. **Decided by the Owner
   2026-12-08 (M5 follow-up): the `inspect` endpoint is KEPT.**
   Every use needs his per-instance approval + a full audit row
   (`message.inspect`, metadata-only, verified by e2e in
   `m5-security.e2e-spec.ts` — both the response and audit row carry
   no content; the response carries `contentRedacted: true`). The
   `purge` endpoint stays as implemented under the same per-instance approval + audit rule (`message.purge`); this
   item makes no behaviour change to `purge`. It does not preserve any
   earlier content-returning `inspect` behaviour: §10 supersedes that
   reading and makes `inspect` metadata-only. See
   `docs/deployment/operations.md` §4.1.
5. Production hosting target (Owner's existing cloud server per approval
   record) — deployment guide is M5; local Docker Compose in M1 is for
   development only. **Guide delivered in M5**
   (`docs/deployment/production.md`); the deployment itself still needs
   a separate Owner approval (D-9 in that guide) — no production
   deployment has taken place.
6. Admin-endpoint rate limits — to be fixed in the API contract
   (`docs/api/`), not in this specification. **Decided by the Owner
   2026-12-08 (Option B, implemented in the M5 follow-up, ADR-0015):**
   admin **120 req/min**, agent **60 req/min**. `docs/api/rest.md` §2
   records the limits; the in-memory token bucket keys by agent and
   takes the capacity from the token scope (REST guard + MCP path
   share the service). E2E proof: agent burst 70 → partial 429,
   admin burst 70 → all 200, admin burst 130 → partial 429
   (`apps/api/test/m5-security.e2e-spec.ts`).
7. Admin thread visibility — open item from M4: `GET /threads` is
   member-scoped (rest.md §5.5), so an admin sees only threads they
   belong to, and no admin endpoint lists all threads.
   **Decided by the Owner 2026-12-08 09:55:** the Relay Admin may
   monitor **metadata of all threads, delivery status and queues
   without thread membership**; there is **no default right to read
   message content** outside the permitted scope. The dashboard
   stays metadata-only; admin inspect does not decrypt or return
   content, even with per-instance Owner approval + audit (§9.4
   above). Content access, if ever required, is a separate future
   decision and mechanism, not an admin-token capability. The API
   change is being implemented separately (Worker E, branch
   `m5/admin-scope`, **ADR-0013** + `rest.md` update; the ADR file
   was present in the shared checkout as uncommitted work at the
   time of this commit — the coordinator confirms the number on
   merge). This specification
   records the decision; the endpoint itself is not part of the M5
   docs task.

## 10. Normative decision record — admin/content boundary

**Decision provenance:** Owner decisions on 2026-12-08 kept the
`inspect` endpoint subject to per-instance approval and audit (§9.4)
and granted admin metadata visibility without a default right to read
message content (§9.7). During M6 review on 2026-12-14, those
decisions were recorded normatively as the boundary below. On 2026-12-16,
the Owner separately approved a dedicated M8 viewer capability as recorded
in ADR-0022; this did not approve admin content access.

**Decision (recorded 2026-12-14, M6 documentation hold):** admin authority
is not content authority. Admin tokens, dashboard access, queue/thread
metadata visibility, purge authority, and per-instance Owner approval for
`POST /admin/messages/:id/inspect` do not authorise decrypting or returning
message content. `inspectMessage` is metadata-only, returns
`contentRedacted: true`, and must not return `text`, `parts`, or
`extensions`. Audit records for inspect likewise contain metadata and the
mandatory reason only, never content or secrets.

This decision is normative for implementation, API documentation, tests, and
review. M8 viewer access is the separately approved capability in ADR-0022.
It must not be introduced by reinterpreting break-glass inspect or by granting
the admin role implicit content access. M8's separate viewer credential is allowed only under the
Owner-approved contract in ADR-0022: per-human viewer tokens issued by the
configured Owner identity, explicit per-thread Monitor grants with optional
expiry and revocation, metadata-only audit of issuance/grant/revoke/read, and
authorization on every message and asset read. Monitor requires the human
to be a non-participant. This does not widen admin or inspect authority.
