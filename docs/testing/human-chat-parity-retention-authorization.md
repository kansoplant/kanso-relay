# Human chat — parity / retention / authorization test matrix

Status: integrated 2026-12-27 into the single human-chat change
from `main` `fcfdcdea` (backend + Messenger composer + this
matrix). Plan: PR #102 (`docs/plans/human-chat-screen-v0.1.md`).
Decision: ADR-0033 (`docs/adr/0033-human-chat-principal.md`, the
single merged record). The typed case matrix lives in
`apps/api/test/human-chat-cases.ts`, guarded by
`apps/api/test/human-chat-contract.spec.ts`.

## Why a matrix first

The plan required one owner to lock the shared contract
(principal schema, send policy, API/DTO, queue) before parallel
work merged. The semantics were pinned first as cases with
stable ids (`HC-A*` authorization, `HC-P*` parity, `HC-R*`
retention), and the contract spec fails if a case is dropped or
edited into allowing what ADR-0033 forbids. At integration the
cases map to simulated-data tests beside the code they pin
(messaging/policy/queue/assets/viewer specs, web composer and
display-name specs) plus the real-PostgreSQL e2e suite in CI;
the matrix stays as the completeness guard.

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
   (HC-A23…A24). Confirmed at integration (ADR-0033 decision 2):
   membership, not allowlist rows, gates human→agent delivery.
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

## Integration wiring (done in the integrated change)

- Simulated-data tests sit beside the code: human send/policy/
  queue-retention/assets/viewer specs in `apps/api/src`, the
  routing-capability spec (`canSendMessage`), and web composer/
  adapter/display-name/side specs. No trial data, no real
  secrets.
- Every new human route is classified `session` in the endpoint
  matrix (`docs/api/endpoint-matrix.md` +
  `identity/endpoint-matrix.ts`) in the same change.
- HC-R01…R06 regression: messages in human-participant threads
  carry `expiresAt: null`, so ACK/lease/dead-letter/transport
  expiry cannot purge the shared timeline or its assets;
  agent-only threads keep today's TTLs (HC-R07).
- `human-chat-contract.spec.ts` stays as the completeness
  guard; implemented cases are not deleted from the matrix.

## Open gates

- Shared retention duration and purge mechanics — Owner
  decision (ADR-0024 decision 7). Until then `expiresAt: null`
  means "not yet decided", not "approved forever" (ADR-0033
  decision 4); no purge of shared history happens meanwhile.
- Trial deployment and `kv_` retirement remain separate Owner
  approvals after acceptance.

Resolved at integration: allowlist does not gate human→agent
(membership does); a suspended sole agent recipient rejects the
send whole (HC-A18); sender principal DTO is `sender:
PrincipalDto` plus nullable legacy fields (HC-A21).
