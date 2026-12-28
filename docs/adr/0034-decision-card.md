# ADR-0034 — Decision card: canonical request, atomic resolve, opaque state, 90-day/7-day retention

- Status: Proposed (2026-12-28, decision-card backend/shared
  change; merging this change is the acceptance record). Plan:
  `docs/plans/decision-card-v0.1.md`; spec:
  `docs/m9/spec-m9-human-participation.md` §4.8. Owner decisions
  2026-12-28: decision artifacts retained 90 days from creation,
  idempotent-retry window 7 days. This change is backend/shared
  only: no card UI, no adapter upgrade, no WebSocket/SSE.
- Scope: shared contract/validation, decision state tables and
  migration, resolve/cancel endpoints, MCP `resolve_decision`,
  timeline/read projection, retention. It extends ADR-0019
  (canonical multipart messages), ADR-0022/0024 (Monitor grant
  boundary), ADR-0031 (thread reply/trust) and ADR-0032 (closed
  MCP tool list); transport stays polling (ADR-0008).

## Context

Agents and humans need a structured, auditable way to ask for a
decision inside a thread and record exactly one official answer.
Free text cannot close a question unambiguously, and a
client-authored "answer" message would let any sender forge the
record. The card content (question, options, deciders, chosen
option) is message content, so it must stay inside the encrypted
canonical envelope; yet the server needs durable state to decide
exactly once, expire on the database clock, replay idempotent
retries, and keep refusing a second decision after the content
artifacts are eventually purged. Transport TTL (acked + 24 h,
unacked 7 days) is far shorter than a card's life (expiry up to
30 days), so artifact retention must be separated from queue
delivery retention without weakening either.

## Decision

1. **Canonical contract in shared.** `decision_request` is a
   `data` part (`packages/shared/src/decision-card.ts` contract,
   `decision-card-validation.ts` validation, separate per
   ES-21/ES-22): one card per message, mandatory non-empty text
   fallback, question ≤ 2,000 chars, context ≤ 4,000, 2–8
   immutable options (unique case-sensitive ids ≤ 64 chars,
   label ≤ 120, description ≤ 500), 1–16 deciders, `expires_at`
   required, future, ≤ 30 days after creation, unknown
   `schema_version` refused with `decision_schema_unsupported`.
   The envelope validator runs this gate on every ingress path
   (REST agent/human, MCP, import/adapter sends), so the paths
   cannot drift. Other data kinds pass untouched and never
   become cards.
2. **Only the resolve service creates the answer.** A
   client-submitted `decision_response` part is rejected at the
   canonical gate with `decision_response_forbidden` on every
   send path; only stored-envelope decoding/claim projection may
   carry one. The official response is an encrypted canonical
   message with text fallback `Selected: <label>`, sent by the
   resolver principal, replying to the request message, fanned
   out to the other agent members (humans read the timeline).
   Cancel and expiry create no fanout message; their state is
   visible in the timeline projection and audit.
3. **Opaque state, content only in encrypted messages.** Three
   tables (`DecisionCards20261228150000` migration):
   `decision_cards` (tenant/thread/request/response message ids,
   requester/resolver principal, status, created/expires/
   terminal timestamps, artifact guarantee),
   `decision_idempotency` (principal, action, result status,
   response message id, terminal time, HMAC hashes of the
   idempotency key and option id — never the plaintext key or
   choice), and `decision_tombstones` (decision id, opaque
   thread id, final status, timestamps only). No question,
   label, option, decider or choice plaintext column exists in
   state, idempotency or audit; options/deciders are decrypted
   from the request message during resolve, the selected option
   from the response message during projection/replay. Message
   FKs are `ON DELETE RESTRICT`; the tombstone has no FK and no
   expiry. Rollback refuses once any decision data exists.
4. **Atomic resolve/cancel with a fixed check order.** One
   database transaction, card row locked, conditional terminal
   `UPDATE ... WHERE status='pending' AND expires_at >
   clock_timestamp()`: path thread binding (cross-thread is
   `decision_not_found`) → current thread access (agent member;
   human member, active grant, or Owner-default for agent–agent
   threads only; no access is `decision_forbidden` and never
   leaks terminal state) → option validity (invalid option does
   not burn the idempotency key) → decider/requester authority
   → idempotency → state/expiry on the database clock (resolving
   at exactly `expires_at` is expired). Resolve writes claim,
   encrypted response, fanout, idempotency record, tombstone
   and metadata-only audit in the same transaction; any failure
   rolls all of it back. Naming a decider grants no thread
   access; deciders must be known principals of the tenant at
   send time and are rechecked against current access at
   resolve time. Cancel is requester-with-current-access or
   tenant Owner (the one access exception; cross-tenant stays
   `decision_not_found`).
5. **Endpoints follow existing credential patterns.** Agents:
   `POST /threads/:threadId/decisions/:decisionId/resolve|cancel`
   with Bearer token (viewer tokens rejected). Humans: the same
   paths under `/human/threads/...` with cookie session, CSRF
   and session gate, because every human mutation lives on that
   surface. This is the one narrow Monitor write exception: a
   granted viewer who is a decider may resolve; no composer or
   other write opens, and revoking the grant removes the
   ability. `kv_` viewer tokens see decision state with
   `can_resolve: false` and cannot resolve.
6. **Idempotency and the retry window.** Scope is principal +
   card. Same key + same action/choice returns the original
   result (`duplicate: true`, exactly one response/fanout/audit)
   within 7 days of `max(expires_at, terminal_at)`, including
   retries after `expires_at`; same key with a different
   action/choice is `decision_idempotency_conflict`; a new key
   after a terminal state gets the terminal error. After the
   retry window, every caller that passes thread/access checks
   gets the terminal error — including the original principal,
   key and choice — and the original result is never replayed.
   The indefinite tombstone keeps that refusal correct after
   artifacts are purged.
7. **Retention guarantee.** Artifacts (request/response
   messages, full state, idempotency record) are kept until the
   later of creation + 90 days and `max(expires_at,
   terminal_at)` + 7 days; decision messages carry that horizon
   as `expires_at`, ACK/dead-letter never shorten it, admin
   break-glass purge refuses decision artifacts, and the
   RESTRICT FKs backstop every delete path. Retention expires
   overdue pending cards first (terminal instant =
   `expires_at`, tombstone written), then purges artifacts past
   the guarantee in batches, tombstone first. Queue entries
   remain transport-only and expire normally.
8. **Projection and MCP parity.** Message DTOs on member,
   Messages, Monitor, inbox and claim reads carry
   server-computed `decision` state (`status`, per-viewer
   `can_resolve`, selected option/resolver/resolved time,
   expiry); admin metadata projections omit it. MCP grows from
   10 to 11 tools: `resolve_decision` is a thin shell over the
   same `DecisionsService` (camelCase args mapped to the REST
   body), and `send_message` decision requests go through the
   same canonical gate and send core as REST. No MCP cancel
   tool in this slice.

## Consequences

- A card is decided exactly once under concurrency, retries are
  safe inside the window, and a second decision stays refused
  forever via the tombstone, without any content plaintext
  outside the encrypted messages.
- Decision artifacts deliberately outlive transport TTL: a
  30-day card resolved on day 29 still replays its original
  result after `expires_at` inside the window, and storage
  holds request/response/state/idempotency for at least 90
  days. Tombstones accumulate indefinitely by design (one small
  opaque row per card).
- The human resolve path is `/human/threads/...`, not the bare
  `/threads/...` path: UI work must call the human surface for
  cookie sessions and the agent surface for Bearer tokens.
- Simulated coverage: shared contract tests
  (`packages/shared/test/decision-card.test.cjs`) and API specs
  over a transactional fake DataSource
  (`decisions.service.spec.ts`,
  `decision-send-retention.spec.ts`) cover the access/order,
  idempotency, expiry-boundary, concurrency, failure-injection
  rollback, send-parity, projection, retention and migration
  matrices. Real-PostgreSQL migration/concurrency behaviour is
  not proven by this change and remains for e2e/CI on a scratch
  database before merge (repo AGENTS.md "Before merge").

## Alternatives considered

- **Plaintext option/decider columns in the state table** —
  simpler queries, but copies message content outside the
  encrypted envelope and into admin-adjacent storage; rejected.
- **Nulling the state row instead of a tombstone table** — one
  table fewer, but the indefinite minimal record would share a
  lifecycle with purgeable state; rejected.
- **Plaintext idempotency key / option id** — option ids are
  low-entropy and dictionary-attackable from the database
  alone; HMAC hashes with the master key instead.
- **Human resolve on the bare `/threads/...` path** — matches
  the agent path shape, but human mutations are cookie/CSRF/
  gate-bound under `/human/...`; a second human surface would
  fork those rules; rejected.
- **Fanout message on cancel/expire** — symmetric with resolve,
  but cancel/expire are state transitions already visible in
  the timeline projection and audit; a synthetic message would
  need its own contract. Revisit if clients need push-style
  notice; polling clients see the state change.
