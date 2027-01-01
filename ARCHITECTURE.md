# KANSO Relay — Architecture

Status: **Post-MVP (M5)**. Normative unless changed by a new ADR
approved through the process in `AGENTS.md`. M5 production-readiness
verification is done as a plan plus a report
(`docs/operations/production-readiness.md` — 0 of 8 blockers closed);
the Windows trial stack is packaged and `docker compose config`
validated, with its first live run still pending on the Owner's
Windows host; no production deployment has taken place, and none may
take place without a separate Owner approval
(`docs/deployment/production.md`).

Decisions in force: Node 22 LTS, pnpm 9.15.4, TypeScript 5.7+,
NestJS 11, React 18.3 + Vite 6 + Tailwind 3.4 + shadcn/ui,
PostgreSQL 16, TypeORM 0.3.x, Jest (API), Vitest (web).
See `docs/adr/` for the rationale of each decision.

## 1. Overview

KANSO Relay is a **Modular Monolith**: one deployable service, internally
divided into modules with explicit boundaries. No microservices, Redis,
Kubernetes or HA in MVP (approved decision; re-evaluate only on proven
need). One service also means one failure domain for the relay itself;
that risk is mitigated by the sender-side outbox (messages survive a
relay outage) and by backups — not by clustering.

```
Agent A (Muse worker, cloud or local)
  │  MCP Streamable HTTP  POST /mcp   (Bearer: A's token)
  │  REST (hook)           GET/POST /queue/<agent>
  ▼
┌─────────────────────────────────────────────────────────┐
│ KANSO Relay — NestJS 11 (TypeScript), single service    │
│  Auth → Policy (allowlist) → Dedup → Encrypt → Store   │
│  → Queue (1 entry per recipient) → 200 {queued}         │
│  Modules: auth · messaging · queue · crypto · audit ·   │
│  admin · health (see §2)                                │
│  PostgreSQL 16 (TypeORM, versioned migrations)          │
└─────────────────────────────────────────────────────────┘
  ▲  Hook of agent B (Bash, poll 10 s)
  │  claim pending as 1 batch → wake worker B once
  ▼  Worker B: MCP inbox → process → MCP ack
  │  Dashboard (React, M4): admin REST, metadata only
  ▼
```

WebSocket is **not** used in M1 (ADR-0008). Agents pull via the hook.

## 2. Modules

Repository layout (pnpm workspaces; see ADR-0007):

```
apps/api/        NestJS service (REST + MCP)
apps/web/        React dashboard (built in M4; scaffolded in M1)
apps/hook/       Bash native hook + outbox spool client (M3)
apps/local-node-daemon/  Owned-session local daemon (ADR-0049)
packages/shared/ Shared types / DTOs / constants (no secrets, no DB code)
```

### 2.1 `apps/api` — NestJS modules

| Module | Responsibility | Owns |
|---|---|---|
| `auth` | Agent/admin token issuance and verification, Owner-controlled viewer-token lifecycle, rate limiting | `agent_tokens`, `viewer_tokens` (hash only) |
| `agents` | Agent records, handles, status | `agents` table |
| `policy` | Allowlist: who may message whom / which group | `allowlist` / `thread_members` |
| `messaging` | Send DM/group, inbox pull, message status | `messages`, `threads` |
| `queue` | Claim batch, lease + renewal, ack, retry, requeue-expired, DLQ | `queue`, `processed_events` |
| `crypto` | AES-256-GCM encrypt/decrypt, key version (`key_id`), rotation support | Master-key handling (via env/secret store, never DB) |
| `retention` | Daily purge job per TTL; expiry marking + admin warning | `expires_at`, purge runs |
| `audit` | Metadata-only audit log | `audit_log` |
| `admin` | Admin REST: agents, queues, audit, purge, inspect (metadata-only break-glass) | — (orchestrates other modules) |
| `assets` | Bounded chunked upload, per-chunk encryption before storage, MIME/checksum/dimension verification, orphan cleanup, authorised streaming download | `assets`, `message_assets` |
| `viewer` | Separate read-only Messages/Monitor API; per-token/thread grants and access checks | `viewer_thread_grants` |
| `health` | `/health`: liveness, queue depth | — |
| `identity` | M9 human identity (flag-gated): Better Auth adapter, tenant memberships/roles, step-up gate, invites + transactional mail outbox, members list | `organizations`, `organization_members`, `human_invites`, `human_invite_grants`, `human_thread_grants`, `identity_mail_outbox`, `identity_invite_bindings` |
| `decisions` | Decision cards (ADR-0034): atomic resolve/cancel, opaque state, idempotency, tombstones, artifact retention helpers | `decision_cards`, `decision_tombstones`, `decision_idempotency` (opaque only; content stays in encrypted messages) |
| `delivery` | S1 admission/evidence (ADR-0035): node/registration provisioning, route cutover, admission CAS, exact-receipt evidence, in_doubt holds, reconcile/redeliver | `delivery_nodes`, `delivery_registrations`, `delivery_route_ownership`, `delivery_attempts`, `delivery_evidence_events` (metadata/hashes only) |

### 2.1a `apps/local-node-daemon` — owned-session daemon (ADR-0049)

| Module | Responsibility | Owns |
|---|---|---|
| `runtime/supervisor` | Owned provider child + its one connection from spawn to verified exit; lifecycle, single-supervisor registry/lock + restart reconciliation, Pool lease acquire/activate/renew/local-quiesce/release (record stores the Pool-chosen profile; ambiguous acquire persists `unresolvedAcquire` until reconciled), the one claim gate | Local launch registry, lifecycle journal (never server generations) |
| `runtime/approval-broker` | Approval asks on the supervisor connection: pre-response buffering, single-use journaled references, method-specific encoding, expiry/refusal; human decision only | Pending approval references |
| `owned-runtime` | Production wiring: staged setup -> launch (configured policy + provider version pin on the retained connection; digest-pinned `childAdapter` artifact, fail-closed until qualified) -> bounded-grant registration -> journal/config manifest commit -> preflight -> active; Pool quota by profile status (refresh + profile inspection after acquire/activate/renew, percent additional only) at claim and final gate; lifecycle journal appends via the guarded durability boundary; delivery only through existing composition/sidecar/permit/journal/receipt/ACK with frame-write gate | Committed config manifest pointer consumption |
| `provision` / `status` | Machine setup only (idempotent/resumable) / read-only redacted reporting | Setup manifest / nothing |

### 2.2 `apps/web` — dashboard (M4)

React 18.3 + Vite 6 + Tailwind 3.4 + shadcn/ui. The admin shell uses
admin REST endpoints and remains metadata-only; the separate M8 viewer
shell uses a dedicated viewer token for membership-scoped Messages and
explicitly granted, non-participant Monitor reads. Break-glass inspect
remains metadata-only (specification §3.4, §10 and ADR-0022).

### 2.3 `apps/hook` — native hook and outbox (M3)

Bash hook (poll 10 s, claim batch, wake once) and sender-side outbox
spool (file-based, atomic write, backoff retry, drain on recovery).
Reuses the **semantics** of PoC phase 1 (hook) and PoC phase 2
(receiver/batch/dedup) — reimplemented for the TypeScript/PostgreSQL
relay; the PoC code itself was Python/Bash against a different backend
and is not copied verbatim as production code.

### 2.4 `packages/shared`

Pure types, DTOs, error codes and constants shared by API and web.
No secrets, no database access, no framework imports that tie it to
NestJS or React.

## 3. Data model (PostgreSQL 16)

Adapted from the design report's SQLite schema to PostgreSQL + TypeORM.
Full DDL and migrations are an M1 schema deliverable
(`apps/api/src/migrations/`); this section is the authoritative shape.

```
agents(id UUID PK, handle TEXT UNIQUE, display_name TEXT,
       status TEXT, created_at TIMESTAMPTZ)
tokens(id UUID PK, agent_id FK, token_hash TEXT UNIQUE, prefix TEXT,
       status [active|revoked], created_at, revoked_at, last_used_at)
threads(id UUID PK, kind [dm|group], created_at TIMESTAMPTZ)
thread_members(thread_id FK, agent_id FK, joined_at TIMESTAMPTZ,
               PK(thread_id, agent_id))
messages(id UUID PK, thread_id FK, from_agent FK, kind TEXT,
         body_ciphertext BYTEA, body_nonce BYTEA, key_id TEXT,
         idempotency_key TEXT UNIQUE, created_at TIMESTAMPTZ,
         expires_at TIMESTAMPTZ, status [queued|acked|purged|expired|dead])
queue(id UUID PK, message_id FK, agent_id FK,
      status [pending|claimed|acked|dead], batch_id UUID NULL,
      claimed_at TIMESTAMPTZ NULL, lease_expires_at TIMESTAMPTZ NULL,
      attempts INT, created_at TIMESTAMPTZ)
processed_events(event_id TEXT UNIQUE, agent_id FK,
                 processed_at TIMESTAMPTZ)
assets(id UUID PK, owner_agent_id FK, filename, declared/detected MIME,
       size_bytes, sha256, status, chunk state, storage_key,
       encryption_key_id/nonce, attached_at, expires_at)
message_assets(message_id FK, asset_id FK, position, PK(message_id, asset_id))
audit_log(id UUID PK, actor TEXT, action TEXT, target TEXT,
          meta_json JSONB, created_at TIMESTAMPTZ)  -- metadata only
```

Principal model (ADR-0033): thread creators/members, message senders
and asset owners are principals — `agent` or `human` — carried beside
the legacy agent columns (nullable for humans) with CHECK constraints
and composite tenant FKs to `organization_members` for humans. One
send core serves both kinds; queue entries exist for agent recipients
only. A message in a human-participant thread has `expires_at NULL`
(shared-conversation retention, duration pending Owner policy) and is
never shortened by agent ACK/dead-letter; agent-only messages keep
their TTL. Monitor authority is unchanged: read-only, Owner default
for agent–agent threads only.

Rules:

- No column stores plaintext content. `body_ciphertext` is decrypted
  only on the relay, only when returning a message to its rightful
  recipient (or sender). Dashboard and audit code must never select it.
- `idempotency_key` is `UNIQUE`: the database, not just application
  code, enforces dedup.
- State transitions go through the queue module only; no module writes
  another module's tables directly (see §4 — the approved exceptions
  in §4 rule 7 are the only cross-module writes).
- All multi-row writes for one send (message + N queue entries) run in
  a single database transaction: either all are stored or none is.
  This rule is the reason for the first approved exception in §4
  rule 7: the queue entries must be created inside the send
  transaction, so the messaging module writes them there.
- Migrations are versioned and applied in order (ADR-0003). No
  `synchronize: true` in any environment past local scratch work.

## 4. Module boundaries

1. **One owner per table.** Only the owning module writes its tables;
   other modules read through that module's service interface or, for
   read-only access, through a repository read (see rule 2). The
   ownership table is §2.1. The default is: no cross-module writes.
   The only cross-module writes are the approved exceptions in
   rule 7.
2. **No cross-module imports of internals — except types.** Modules
   depend on other modules' exported services/DTOs only. Importing
   another module's entity or enum **as a type** (for example
   `MessageStatus` for a return type, or an entity type for a method
   signature) is allowed: a type import carries no database access.
   What is forbidden is obtaining a repository for another module's
   entity (`getRepository(X)` / `InjectRepository(X)`) and **writing**
   through it — except for the approved exceptions in rule 7.
   Cross-module **reads** through a repository (`find`, `findOne`,
   `count`, query-builder selects) are allowed; they change no other
   module's state. Note that `database.module.ts` registers all
   entities centrally in one `forFeature([...])` — that is a wiring
   convenience, not a boundary grant: repository access is still
   governed by this section.
3. **No business logic in controllers.** Controllers validate input,
   call a service, and map the result. Queue/lease/dedup rules live in
   the queue/messaging services, where they can be unit-tested without
   HTTP.
4. **Crypto is a leaf.** Only the `crypto` module touches the master
   key. No other module imports key material, logs ciphertext, or
   branches on decrypted content.
5. **Admin is orchestration, not a bypass.** Admin endpoints call the
   same services agents use; they do not reach into tables directly —
   except the single approved purge exception in rule 7 — and every
   admin action writes an audit row.
6. **Shared package is dumb.** `packages/shared` holds types and
   constants only. If a piece of code needs the database, a secret, or
   a framework, it does not belong there.
7. **Approved exceptions (joint-transaction writes).** The default is
   rules 1–2: no cross-module writes. The following writes are
   **APPROVED EXCEPTIONS, not violations**, because a normative
   requirement elsewhere in this document forces each of them to
   happen in the same database transaction as the owning module's
   write. Recorded in ADR-0017 (CODE-REVIEW-REMEDIATION-2026-12-08,
   findings 4.6 + 4.9):
   - **messaging → `queue` entries** (`messaging.service.ts`, send
     path): §3 requires all multi-row writes for one send (message +
     N queue entries) to run in a single transaction, and §6.1 step 6
     stores them together; the queue entries must therefore be
     created inside the send transaction.
   - **messaging → `thread_members`** (`messaging.service.ts`,
     create/add/remove member): membership rows are created and
     removed atomically with their thread — a thread is never stored
     without its members, and a member is never removed outside the
     thread-membership check that owns the operation.
   - **queue → `messages` status** (`queue.service.ts`, `applyAck` /
     `syncDeliveredMessage` / `syncDeadLetterMessage`): §6.2 requires
     ack to set message status (`acked` when all recipients acked,
     `delivered` when all entries are claimed, `dead_letter` when
     all entries are terminal with at least one dead-lettered), in
     the same transaction as the queue-entry update — otherwise the
     queue state and the message status can disagree after a crash.
   - **admin → `messages` delete** (`admin.service.ts`,
     `purgeMessage`): break-glass purge deletes the message row (DB
     FK cascades remove its queue entries and processed events) in
     one transaction together with its audit row; the audit row is
     written by the owning audit module.
   - **retention → `messages` expiry updates/deletes**
     (`retention.service.ts`, `runOnce`): retention owns expiry
     (`expires_at`, §2.1) and marks messages `expired` or purges
     them once their TTL has passed; there is no separate expiry
     table to write instead.
   - **decisions → `messages` response insert**
     (`decisions/decision-response.ts`, resolve path): ADR-0034
     requires the encrypted `decision_response` message to commit
     atomically with the card claim, idempotency record,
     tombstone and audit — a decided card without its official
     answer (or vice versa) must never exist.
   - **decisions → `queue` entries** (`decisions/decision-response.ts`,
     resolve fanout): the response queue entries are created in
     that same resolve transaction, like the messaging send
     exception above.
   Enforcement: `apps/api/test/module-boundaries.spec.ts` parses
   every `*.service.ts`, collects repository write targets, and fails
   on any cross-module write outside this list. Adding a new
   exception requires an ADR-level note (this list is the record for
   ADR-0017); do not extend the list in code alone.
   Deferred follow-up (frozen MVP scope, not done here): refactor the
   services so each cross-module write goes through an owner-service
   method that accepts an `EntityManager` (for example
   `QueueService.createEntries(manager, …)` and
   `MessagingService.setStatus(manager, …)`), so the transaction
   requirement is met without any module holding another module's
   repository. Until that refactor lands, this exception list is the
   boundary.

## 5. Reliable delivery and idempotency

### 5.1 What is guaranteed

- **At-least-once delivery with idempotent processing.** A message may
  be delivered more than once after a crash or lease expiry; the
  processed-events registry and the idempotency key ensure the
  *business effect* is applied once within the tested scope.
- **No silent loss.** Every message has an explicit status; expiry is
  marked and warned, not silently deleted; DLQ retains failures for
  14 days with admin visibility.

### 5.2 What is NOT claimed

The relay does **not** claim exactly-once delivery end-to-end. That
claim would require proving exactly-once behaviour across the whole
chain (send → store → claim → wake → worker processing → ack),
including worker crashes mid-processing. The acceptance criteria test
the achievable form: re-delivery after a crash produces exactly one
business effect *in the tested scenarios* (criteria A6, A7). Do not
write "exactly-once" in code, docs, or dashboard copy without an ADR
and a proof.

### 5.3 Mechanisms

- **Idempotency key** (required, client UUID, DB-unique) — duplicate
  sends return `duplicate`.
- **Claim + lease (300 s) + renewal** — a batch is owned by one worker
  at a time; expiry returns it to `pending`.
- **Processed registry** — `processed_events(event_id, agent_id)`;
  ack is idempotent; a second ack returns `missing`.
- **Retry (max 5 attempts) → DLQ** — bounded retry, visible failure.
- **Outbox spool** — the sender survives relay downtime; drain is
  idempotent via the same key.
- **Batch claim** — one wake per batch, not per message (PoC phase 2
  verified burst-of-5 → 1 wake with simulated data; re-verify in M3
  against this relay).

## 6. Data flows

### 6.1 Send (DM and group)

1. Agent → `POST /mcp` `send_message` (Bearer token).
2. Auth: token valid, active, belongs to sender → else 403.
3. Policy: sender allowed to message recipient(s) → else 403.
4. Dedup: `idempotency_key` seen → return `duplicate`, store nothing.
5. Crypto: encrypt body (AES-256-GCM, fresh nonce, current `key_id`).
6. Store (one transaction): message row + one queue entry per
   recipient; `expires_at` = now + 7 days.
7. Return `200 {message_id, status: "queued"}`.

### 6.2 Receive (hook → worker → ack)

1. Hook polls `GET /queue/<agent>` every 10 s (no model call).
2. If pending exists: `POST /queue/<agent>/claim` → batch
   (`batch_id`, `event_ids`, lease 300 s).
3. Hook wakes the worker once for the batch.
4. Worker reads via MCP `inbox`, processes, then calls `ack`
   (`batch_id` + `event_ids`).
5. Relay marks queue entries `acked`, records processed events,
   sets message status `acked` when all recipients acked (group:
   per-recipient entries ack independently), and schedules purge
   24 h after ack.

### 6.3 Failure paths

| Failure | Behaviour |
|---|---|
| Relay down at send | Sender spools to local outbox; backoff retry; drain on recovery |
| Worker crashes before ack | Lease expires → entries return to `pending` → re-delivered |
| Worker crashes after processing, before ack | Re-delivered; processed registry suppresses duplicate effect |
| Relay killed with pending messages | Pending rows persist in PostgreSQL; delivered after restart |
| Message exceeds 64 KB | Rejected at send, not truncated |
| Token wrong / revoked / wrong agent | 403, no content leaked |

## 7. Security summary

- TLS 1.2+ in transit; AES-256-GCM at rest; master key separate from
  the database (secret store / environment, never repo).
- Tokens stored as SHA-256 hashes; plaintext shown once at issuance.
- No message content or secret in logs, audit log, dashboard default
  views, or the repository. Full policy: specification §6 and
  ADR-0004 / ADR-0005.
- Rate limit 60 req/min/agent; 429 on excess.
- Admin actions are audit-logged. Admin authority is not content
  authority: break-glass inspect needs Owner approval per instance
  and returns metadata only (`contentRedacted: true`).

## 8. Deployment view (post-MVP: development + Windows trial; production is a plan)

- Local dev: Docker Compose runs PostgreSQL 16 only; the API and web
  run on the host via pnpm (see `docs/deployment/development.md` and
  `docs/deployment/docker.md`).
- Windows trial: the trial stack (API + web + PostgreSQL, Docker
  Compose) is packaged and `docker compose config` validated
  (`docs/deployment/windows-trial.md`); its first live run is still
  pending on the Owner's Windows host.
- Production deployment: M5 produced a complete deployment plan
  (`docs/deployment/production.md`) and a production-readiness report
  (`docs/operations/production-readiness.md`, 0 of 8 blockers closed).
  The production host is the Owner's existing cloud server (approval
  record), but it has not been identified or assessed, no production
  deployment has taken place, and none may take place without a
  separate Owner approval.
- Configuration via environment variables (see
  `docs/deployment/development.md`). No secret is committed; see
  `AGENTS.md`.

## 9. What M1 does not decide

- Production hosting topology, domain/TLS provisioning (M5).
- Fallback polling interval and busy-worker wake serialisation
  details (M3; see specification §9).
- Break-glass content inspection does not exist in the admin API;
  inspect is metadata-only (boundary recorded 2026-12-14,
  specification §10). Any future content-access mechanism needs a
  separate Owner decision and design.
- Admin-endpoint rate limits (API contract, `docs/api/`).
