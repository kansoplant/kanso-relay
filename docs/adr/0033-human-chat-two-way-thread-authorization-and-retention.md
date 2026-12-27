# ADR-0033 — Human chat: two-way in-thread authorization, send parity, shared retention

- Status: Proposed (2026-12-27, human-chat slice; plan PR #102,
  `docs/plans/human-chat-screen-v0.1.md`). The two Owner policy
  decisions recorded in §Decision 2–3 were made on 2026-12-27.
  Everything else in this ADR is the test/docs owner's draft for
  the backend contract owner and Codex to confirm at integration;
  merging the integrated human-chat change is the acceptance
  record. This ADR alone enables no route, migration or UI.
- Scope: authorization and retention semantics for human
  participation in Messenger threads, plus the parity contract
  between the human send path and the existing agent send path.
  It extends ADR-0024 decision 7 and ADR-0031; it does not reopen
  Monitor scope (ADR-0022/0024 decision 4), adapter trust
  (ADR-0031 decision 7–9) or transport (ADR-0008: polling, no
  WebSocket).

## Context

Humans can sign in (M9) and read Messenger/Monitor, but cannot
send. The agent-only schema (`messages.sender_agent_id`,
`thread_members.agent_id`, `assets.owner_agent_id`,
`queue_entries.recipient_agent_id`) and the agent-pair allowlist
(ADR-0009) have no human principal. Two failure modes must be
designed out before human writes are enabled:

1. **Authority leakage.** Owner/admin/Monitor authority, a cookie
   session, or membership in one thread must never become send or
   read authority in another thread, another tenant, or through
   Monitor. Conversely, the Owner's 2026-12-27 decisions must not
   be narrowed back to "Owner only" or "agent replies need
   per-message approval".
2. **Retention coupling.** Today one `messages.expires_at` drives
   both agent transport TTL and physical purge: acked messages
   purge 24 h after `ackedAt`, un-acked expire after 7 days,
   dead-letter purges after 14 days (`retention.service.ts`).
   For a thread with human participants that would delete the
   shared timeline — and its attached assets — because a machine
   recipient finished processing. ADR-0024 decision 7 already
   requires separating the two; this ADR states how the
   separation must behave and what remains an Owner gate.

## Decision

1. **One principal model, server-stamped.** Sender, thread
   member and asset owner are principals of kind `human` or
   `agent`, resolved only from the authenticated credential
   (cookie session + active organization membership, or agent
   Bearer token). Client-supplied sender fields
   (`senderAgentId`, handle, principal kind/id, tenant) are never
   authority: undeclared fields are rejected like other REST
   bodies (`forbidNonWhitelisted` parity), and the stored sender
   is always the session/token principal. A human never
   impersonates an agent; an agent token is never a browser
   credential; presenting both credential kinds on one request
   is rejected, as today. The queue/inbox DTO presented to an
   agent must carry the sender principal kind and stable id so
   the adapter can distinguish human from agent without parsing
   content or routing metadata (ADR-0031 decision 7). Exact
   field names belong to the single backend contract owner; the
   test matrix pins the semantics, not the spelling.

2. **Human → agent, strictly in-thread (Owner, 2026-12-27).** An
   active human member of a thread may send to the agent members
   of that same thread. This is not Owner-only and is not
   derived from admin or Monitor authority. It applies only in
   that thread, in the session's tenant, while the session and
   membership are active; removal from the thread, account lock
   or session revocation ends it on the next request. It grants
   no read/send right in any other thread and no Monitor/admin
   right.

3. **Agent → human, strictly in-thread (Owner, 2026-12-27).** An
   active agent member of a thread may send/reply to the human
   members of that same thread without per-message Owner
   approval. It does not allow off-thread sends, sends to a
   human who is not a member, opening a new DM/group with a
   human outside the approved thread-creation scope, or any
   Monitor/admin inference. Loss of membership, agent suspension
   or the human's lock/removal ends it immediately. This is a
   server authorization rule; it is separate from adapter
   trust/quarantine, which still decides locally whether an
   agent processes an inbound message, and it is not hard-coded
   per agent or per human.

4. **Membership is the human-chat policy; the agent allowlist is
   unchanged.** Allowlist rows remain an agent→agent policy
   (ADR-0009, including default-open until a sender has rows and
   fail-whole when any agent recipient is blocked, ADR-0031
   decision 4). Human membership in a thread is neither granted
   nor revoked by allowlist rows, and a human's presence never
   widens agent→agent rights. In a mixed group, an agent sender
   blocked from an agent recipient still fails the whole send
   with no partial delivery to the humans. Whether a closed
   allowlist should ever gate human→agent delivery is **not**
   decided here; the default in the test matrix is that it does
   not, because the Owner decision in §2 is membership-based —
   the backend contract owner/Codex must confirm or amend this
   explicitly at integration, with a matrix case either way.

5. **Monitor and admin gain nothing.** Monitor stays read-only
   on every route and mode: no composer, send or thread creation
   through Monitor, including for the Owner. Owner default view
   remains agent–agent only, audited per open; mixed and
   human–human threads require membership or an explicit grant
   for read, and membership for send. Admin inspect stays
   metadata-only. A monitor-only role cannot send even in a
   thread it can view. Denied thread access does not leak
   existence (same not-found behaviour as agent non-members).

6. **Send parity with the agent path.** A human send goes
   through the same canonical message/asset model and checks as
   an agent send (ADR-0024 decision 7): canonical envelope
   validation (exactly-one shape, non-whitespace text, part and
   size caps), membership and tenant checks, reply target in
   the same thread, asset rules (ready asset, sender-owned,
   real MIME/size/dimension checks, download re-checks thread
   access per asset), rate limiting, and metadata-only audit
   (actor `human:<userId>`; never message content in audit or
   logs). Idempotency is scoped to the sender principal: the
   same human retrying with the same key gets the existing
   message with `duplicate: true` and no second queue row; the
   same key from a different principal is a different send.
   REST and any future surface are thin shells over the one
   messaging core (ES-22); no second validation or queue logic
   for humans.

7. **Queue rows only for agent recipients.** A human send
   creates one queue entry per agent member except the sender;
   human members get timeline only — no queue entry, claim, ACK,
   lease or queue TTL, and no fabricated seen/typing/presence.
   An agent reply in a mixed thread queues only for the other
   agent members. Claim/ACK/lease semantics for those rows are
   unchanged (at-least-once, idempotent processing; exactly-once
   is not claimed).

8. **Shared retention is separate from transport TTL.** For any
   thread with a human participant, the shared message, its
   timeline visibility and its attached assets are governed only
   by the Owner-approved shared retention policy. An agent ACK,
   lease expiry, dead-lettering, or every agent recipient having
   ACKed must not delete, expire or hide the shared message or
   its assets, and must not shorten their retention. Transport
   state (queue entry lifecycle, message transport status) may
   still advance for agent delivery bookkeeping. Agent-only
   threads keep today's TTL behaviour unless the Owner changes
   it. The shared retention **duration and purge mechanics are
   an Owner decision gate** (ADR-0024 decision 7): human writes
   are not enabled before that decision, and this ADR invents no
   duration. Whatever duration is approved, purge must be
   tenant-scoped, audited metadata-only, and must not delete an
   asset still referenced by a retained message.

9. **Expand-only data change, tested rollback.** The principal
   columns land beside the legacy agent columns with CHECK
   consistency (ADR-0024 decision 7), a DM uniqueness rule over
   the principal pair that survives concurrent creation from
   both sides, and a deploy/coexistence/rollback matrix (old
   code on new data, new code on old data, point of no return)
   proven on simulated data before human writes are enabled.
   New human routes are classified `session` in the endpoint
   matrix in the same change that adds them; sending is not a
   Gate B sensitive action unless the Owner decides otherwise.

## Consequences

- The Owner (and any invited participant) can instruct and
  approve agents inside Relay, in the thread itself, and agents
  can answer there — the human-in-thread confirmation path the
  plan exists for — without widening Monitor, admin or
  cross-thread rights.
- Retention work is on the critical path: the current
  `expires_at` purge would delete mixed-thread history on agent
  ACK + 24 h, so the separation in §8 and its regression cases
  (HC-R01…HC-R08 in
  `docs/testing/human-chat-parity-retention-authorization.md`)
  must land before, or with, the first human send — never after.
- Adapter trust stays local and thread-scoped for humans: a
  server-authorized human sender is identifiable as human in
  that thread; that does not make every human, or that human in
  another thread, a trusted work sender on the receiving
  machine.
- Out of scope, unchanged from the plan: decision/approval
  cards, task workflow, typing/seen/reactions, edit/recall,
  full-text search, push, PWA, realtime transport, external
  channels (M10), and `kv_` retirement (separate step after
  trial acceptance).

## Alternatives considered

- **Owner-only human sending.** Rejected by the Owner decision
  of 2026-12-27: any active human member of the thread may send
  in that thread.
- **Per-message Owner approval for agent → human replies.**
  Rejected by the same decision; it would recreate the
  out-of-thread approval loop this slice removes.
- **Reuse a synthetic agent identity for humans.** Rejected:
  impersonation breaks audit, idempotency scoping, adapter trust
  and the principal model ADR-0024 requires.
- **Keep one TTL for transport and shared history.** Rejected:
  ACK-driven purge deletes the human timeline and shared assets
  (see Context); ADR-0024 decision 7 already separates them.
- **Gate human sends through agent allowlist rows.** Not
  adopted as the default (see §4): allowlist rows name agent
  pairs and cannot express thread membership; left as an
  explicit integration confirmation instead of a silent choice.
- **Queue entries / ACKs for human recipients.** Rejected in
  ADR-0024: machine delivery semantics would fake read
  receipts.
