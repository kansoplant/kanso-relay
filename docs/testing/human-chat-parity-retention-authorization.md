# Human chat — parity / retention / authorization test matrix

Status: prepared 2026-12-27 on `test/human-chat-parity-retention-auth`
from `main` `fcfdcdea`, in parallel with the backend and UI owners.
Plan: PR #102 (`docs/plans/human-chat-screen-v0.1.md`). Decision
draft: ADR-0033. This branch changes no backend or UI production
code; it adds the ADR draft, this document, and the typed case
matrix in `apps/api/test/human-chat-cases.ts` guarded by
`apps/api/test/human-chat-contract.spec.ts`.

## Why a matrix first

The plan requires one owner to lock the shared contract (principal
schema, send policy, API/DTO, queue) before parallel work merges.
Until that contract exists, executable tests would have to guess
route and field spellings and would churn or, worse, silently pin
the wrong contract. So the semantics are pinned now as cases with
stable ids (`HC-A*` authorization, `HC-P*` parity, `HC-R*`
retention), and the contract spec fails if a case is dropped or
edited into allowing what ADR-0033 forbids. At integration, each
case id must map to a real simulated-data test; a case without a
mapped test blocks enabling human writes.

## The rules being tested

1. **Two-way, strictly in-thread** (Owner, 2026-12-27): an active
   human member may send to agent members of the same thread
   (not Owner-only); an active agent member may reply to human
   members of the same thread (no per-message Owner approval).
   Nothing outside that thread/tenant is granted (HC-A01…A04,
   denied in HC-A05…A09).
2. **Monitor/admin gain nothing**: Monitor read-only on every
   route, Owner default view agent–agent only, admin
   metadata-only, monitor-only role cannot send (HC-A11…A14).
3. **Lifecycle is immediate**: removal, lock, session revocation
   or agent suspension ends send authority on the next request
   (HC-A15…A18).
4. **Identity is server-stamped**: forged sender fields and dual
   credentials never work; the queue DTO carries the human
   principal kind/id; server authorization does not create global
   adapter trust (HC-A19…A22).
5. **Allowlist unchanged**: agent→agent rows still gate and fail
   whole in mixed groups; a human's presence widens nothing
   (HC-A23…A24). Open confirmation for the contract owner/Codex:
   ADR-0033 §4 defaults to membership (not allowlist rows) gating
   human→agent delivery.
6. **Send parity**: same canonical validation, principal-scoped
   idempotency, rate limit, metadata-only audit and asset rules
   as the agent path; no fabricated presence/seen/typing/unread;
   expand-only migration with a tested rollback matrix
   (HC-P01…P10).
7. **Retention separation**: in a thread with a human
   participant, agent ACK, lease expiry, dead-letter or
   transport expiry never deletes/hides the shared message,
   timeline or attached assets; only the Owner-approved shared
   retention policy purges them, tenant-scoped and audited.
   Agent-only threads keep today's TTLs (HC-R01…R08).

## Integration wiring (backend contract owner)

- Map every `HC-*` id to a test name containing the id, using
  simulated accounts/data only (no trial data, no real secrets).
  Suggested homes, following existing layout: authorization and
  parity beside the messaging/human service specs and the
  identity endpoint-matrix spec; retention beside
  `apps/api/test/messaging-queue-retention.e2e-spec.ts` /
  `retention-cases.ts`, reusing their real-PostgreSQL harness.
- Classify every new human route `session` in the endpoint
  matrix in the same change; HC-A11/A20 must also pass at HTTP
  level (Monitor mode and dual credential), not only in service
  tests.
- HC-R01…R06 are regression tests against today's
  `expires_at`-driven purge: they are expected to fail against
  the current retention behaviour for mixed threads and must be
  green before human writes are enabled, together with the
  Owner's shared-retention duration decision (ADR-0033 §8).
- Keep `human-chat-contract.spec.ts` as the completeness guard;
  when a case is implemented, do not delete it from the matrix.
- Add the CHANGELOG entry at integration (this branch avoids
  touching shared files so backend/UI branches do not conflict).

## Open gates (not decided by this branch)

- Shared retention duration and purge mechanics — Owner decision
  before human writes are enabled (ADR-0024 decision 7).
- Whether a closed agent allowlist ever gates human→agent
  delivery — contract owner/Codex confirmation (ADR-0033 §4);
  matrix default: no.
- Suspended sole agent recipient (HC-A18): reject vs queue
  nowhere — contract owner pins one behaviour in the mapped test.
- Exact DTO field names for the sender principal — contract
  owner; semantics pinned by HC-A21.
- Trial deployment and `kv_` retirement remain separate Owner
  approvals after acceptance.
