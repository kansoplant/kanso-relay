# ADR-0033 — Human chat: unified principal, two-way in-thread authorization, send parity, shared retention

- Status: Proposed (2026-12-27, integrated human-chat change:
  backend + Messenger composer UI + parity/retention/
  authorization test matrix; merging this change is the
  acceptance record). Plan:
  `docs/plans/human-chat-screen-v0.1.md` (PR #102, head `645ee7d2`),
  Owner decisions 2026-12-27 (human→agent and agent→human,
  strictly in the same thread). This is the single ADR-0033:
  the backend principal draft and the test/docs authorization
  draft were merged at integration, not kept as two records.
- Scope: principal/policy/API/DTO/queue/assets, the Messenger
  composer, and the HC-A/P/R case matrix. No WebSocket/SSE, no
  decision cards, no typing/seen/reaction/edit/recall, no
  Telegram/Zalo/A2A, no `kv_` retirement. It extends ADR-0024
  decision 7 and ADR-0031; Monitor scope (ADR-0022/0024
  decision 4), adapter trust (ADR-0031 decisions 7–9) and
  transport (ADR-0008: polling) are not reopened.

## Context

Messages was empty by construction: humans could monitor agent–agent
threads but were never thread members, so they could not send. The
Owner asked for a real human chat screen where a human talks to
agents (and other humans) in the same threads agents use, without
impersonating an agent and without a second messaging model. The
existing tables assumed every sender/member/asset owner is an agent
(`sender_agent_id NOT NULL`, `thread_members.agent_id NOT NULL`,
`owner_agent_id NOT NULL`), agent queue ACK shortened message
retention to acked+24h, and `assets.service.ts` sat at its ES-21
ceiling before any human asset rights could be added. Two
failure modes had to be designed out: authority leakage
(Owner/admin/Monitor authority, a cookie session, or membership
in one thread becoming send/read authority in another thread,
tenant, or through Monitor — and, conversely, the Owner's
two-way decisions being narrowed back to Owner-only or
per-message approval) and retention coupling (one
`messages.expires_at` driving both agent transport TTL and
physical purge of the shared timeline and its assets).

## Decision

1. **Unified principal, expand-only.** `threads`, `thread_members`,
   `messages` and `assets` gain a principal kind (`agent`|`human`)
   beside the legacy agent columns, which become nullable. CHECK
   constraints pin exactly one principal per row; composite FKs pin
   a human principal to its organization (`organization_members`),
   so cross-tenant human rows cannot exist. Legacy agent writers
   keep working on the new schema through column defaults.
2. **Same-thread send policy** (`policy/thread-send-policy.ts`).
   Agent→agent still requires the allowlist (ADR-0009, including
   fail-whole when any agent recipient is blocked, ADR-0031
   decision 4 — a human's presence never widens agent→agent
   rights and partial delivery to humans does not happen).
   Human→agent, agent→human and human→human are allowed only
   when sender and recipient are active members of the same
   thread in the same tenant; human membership, not allowlist
   rows, gates human→agent delivery. This in-thread send
   authorization is not Owner-only and agent replies need
   no per-message Owner approval; who may create a new
   thread is a separate rule (decision 10). Only a human
   creates a mixed/human thread; an agent replies in-thread
   and never opens a new DM/group with a human.
   Removal from the thread, account lock, session revocation
   or agent suspension ends the authority on the next request;
   a suspended sole agent recipient rejects the human send
   whole rather than queueing nowhere. This grants no Monitor,
   admin or adapter-trust rights, and server authorization
   creates no global adapter trust: the queue DTO stamps the
   sender principal kind/id so the adapter can apply its
   thread-scoped trust/quarantine without parsing content.
3. **One send core, send parity.** Agent and human sends share
   membership, policy, idempotency (scoped to the sender
   principal: human key per tenant+user, retry returns the
   existing message with `duplicate: true` and no second queue
   row), canonical validation (exactly-one shape, non-whitespace
   text, part/size caps), reply-in-thread, asset attach (ready,
   sender-owned, real MIME/size checks, download re-checks
   thread access per asset), queue fan-out, rate limiting and
   metadata-only audit (actor `human:<userId>`, never content).
   Identity is server-stamped from the credential only:
   client-supplied sender/tenant/role fields are rejected as
   undeclared, and cookie + agent token on one request is
   rejected. Queue entries are created for agent recipients
   only; a human recipient has no queue, ACK, lease or TTL, and
   no presence/seen/typing/unread is fabricated. REST and the
   composer are thin shells over this core (ES-22).
4. **Shared retention separation.** A message in a thread with any
   human participant has `expiresAt = null`: agent ACK, lease expiry
   and dead-letter end only that agent's queue entry and never
   shorten or purge the shared timeline or its attached assets.
   Agent-only messages keep the existing TTL. How long shared
   conversation is retained is an open Owner policy decision;
   `null` means "not yet decided", not "approved forever".
5. **DM identity by principal pair.** DM threads carry sorted
   `agent:<id>`/`human:<userId>` pair keys with a partial unique
   index per tenant, so reopening a human–agent DM returns the
   existing thread. Legacy agent DM pair columns stay for old
   writers.
6. **Canonical envelope.** Agent envelopes keep the exact legacy
   shape. Human envelopes carry `senderAgentId: null`,
   `senderPrincipalKind: 'human'` and `senderHumanUserId`; the
   shared validator, JSON Schema and stored-content metadata check
   enforce consistency both ways.
7. **Assets split, then human owner.** Transfer/verification
   mechanics moved to `asset-transfer.ts`, ownership to
   `asset-owner.ts` (ES-21/ES-22) before human rights were added.
   A human uploads through the same chunked encrypted path; access
   is owner or same-tenant thread participant of a linked message,
   foreign access is a non-disclosing 404. Monitor grant download
   stays a separate path.
8. **Monitor boundary unchanged, send capability explicit.**
   Monitor is read-only on every route/mode, including for the
   Owner, and a monitor-only role cannot send even in a viewed
   thread. The Owner default opens agent–agent threads only; a
   thread with a human participant needs membership (Messages)
   or an explicit grant, and denied access does not leak
   existence. Admin inspect/metadata stays metadata-only and
   strips principal display names. `GET /identity/routing`
   carries `canSendMessage` (authorized session, non-monitor
   role) as the server-decided composer capability; the UI
   never infers it from role, and Monitor/`kv_` never carry it.
   The server still checks membership/tenant on every send.
9. **Rollback point of no return.** Migration
   `HumanChatPrincipal20261227160000` reverses cleanly on agent-only
   data; once human-principal rows or retained (`expiresAt IS NULL`)
   messages exist, `down` refuses instead of deleting conversation.
10. **v0.1 thread creation is Owner-only** (Owner decision
    2026-12-27, plan `docs/plans/human-chat-new-conversation-v0.1.md`,
    PR #104). Creating a new human/mixed thread — the
    Messenger "new conversation" flow and its server
    endpoint — requires the Owner role, checked server-side
    from the authenticated principal (role/tenant never from
    client fields); delegated admin, participant and
    monitor-only callers are refused and create no thread,
    membership or message. This restricts creation only:
    decision 2 stands unchanged, so a non-Owner human member
    of an existing thread still sends in that thread, and
    agent replies there still need no per-message Owner
    approval. Opening creation to other members later needs
    a tenant-scoped agent directory contract (the v0.1
    picker reuses the Owner-only settings agent list) and a
    new Owner decision.

## Consequences

- Shared DTOs expose a `PrincipalDto` everywhere and legacy agent
  fields become nullable; the integrated web UI renders human
  principals from it (name label, no fabricated handle, own
  human bubble right in Messenger) instead of assuming
  agent-only fields.
- The HC-A/P/R matrix (`apps/api/test/human-chat-cases.ts`,
  guarded by `human-chat-contract.spec.ts`, described in
  `docs/testing/human-chat-parity-retention-authorization.md`)
  pins the authorization/parity/retention semantics; simulated
  service/UI tests cover the mapped cases in this change, and
  real-PostgreSQL e2e in CI covers migration/retention paths.
- Human membership of a mixed thread is fixed at creation in this
  slice: agent add/remove-member is refused on human-participant
  threads.
- Human sends/uploads are rate-limited per organization+user with
  the existing limiter (60/minute default) and audited metadata-only
  (actor `human:<userId>`, no content or filename).
- Retention, search, push and realtime remain future decisions.

## Alternatives considered

- **Fake agent per human** (reuse agent token in browser): rejected —
  impersonation, wrong audit/trust boundary, plan forbids it.
- **Separate human inbox tables**: rejected — forks the timeline,
  queue and asset model; agents would need two reply paths.
- **Keep acked+24h for mixed threads**: rejected — one agent's ACK
  would delete the human's conversation history.
- **Owner-only human sending / per-message approval for agent
  replies**: rejected by the Owner decisions of 2026-12-27.
  (Owner-only *creation* in v0.1, decision 10, is a separate
  later decision and does not narrow in-thread sending.)
- **Gate human sends through agent allowlist rows**: rejected —
  allowlist rows name agent pairs and cannot express thread
  membership; membership is the human-chat policy (decision 2).
- **Queue entries/ACKs for human recipients**: rejected —
  machine delivery semantics would fake read receipts.
