# ADR-0033 — Human chat principal: one thread model for agents and humans

- Status: Proposed (2026-12-27, human chat backend slice; merging
  this change is the acceptance record). Plan:
  `docs/plans/human-chat-screen-v0.1.md` (PR #102, head `645ee7d2`),
  Owner decision 2026-12-27 (human↔agent same-thread send policy).
- Scope: backend principal/policy/API/DTO/queue/assets only. No UI,
  no WebSocket/SSE, no decision cards, no typing/seen/reaction/
  edit/recall, no Telegram/Zalo/A2A, no `kv_` retirement.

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
ceiling before any human asset rights could be added.

## Decision

1. **Unified principal, expand-only.** `threads`, `thread_members`,
   `messages` and `assets` gain a principal kind (`agent`|`human`)
   beside the legacy agent columns, which become nullable. CHECK
   constraints pin exactly one principal per row; composite FKs pin
   a human principal to its organization (`organization_members`),
   so cross-tenant human rows cannot exist. Legacy agent writers
   keep working on the new schema through column defaults.
2. **Same-thread send policy** (`policy/thread-send-policy.ts`).
   Agent→agent still requires the allowlist. Human→agent,
   agent→human and human→human are allowed only when sender and
   recipient are active members of the same thread in the same
   tenant. Only a human creates a mixed/human thread; an agent
   replies in-thread and never opens a new DM/group with a human.
   This grants no Monitor, admin or adapter-trust rights.
3. **One send core.** Agent and human sends share membership,
   policy, idempotency (human key scoped per tenant+user), canonical
   validation, reply-in-thread, asset attach, queue fan-out and
   audit. Queue entries are created for agent recipients only; a
   human recipient has no queue, ACK, lease or TTL.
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
8. **Monitor boundary unchanged.** Monitor is read-only. The Owner
   default opens agent–agent threads only; a thread with a human
   participant needs membership (Messages) or an explicit grant.
   Admin inspect stays metadata-only and strips principal display
   names.
9. **Rollback point of no return.** Migration
   `HumanChatPrincipal20261227160000` reverses cleanly on agent-only
   data; once human-principal rows or retained (`expiresAt IS NULL`)
   messages exist, `down` refuses instead of deleting conversation.

## Consequences

- Shared DTOs expose a `PrincipalDto` everywhere and legacy agent
  fields become nullable; the web UI slice must adapt (not done in
  this backend slice).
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
