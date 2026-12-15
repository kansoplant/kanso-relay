# ADR-0013: Admin thread scope — metadata of all threads, no membership required

- Status: Accepted (2026-12-08, M5 — Worker E)
- Deciders: Owner anh Trần, approval 2026-12-08 09:55 — Relay Admin may
  monitor metadata of ALL threads, delivery status and queues, without
  being a member of the thread. This ADR records the API change that
  implements that approval; it does not extend it.
- Related: specification §6.3 access matrix (Admin metadata: "All
  (operations)"), rest.md §5.5, §5.8 (break-glass metadata inspection).

## Context

Until M5, `GET /threads`, `GET /threads/:id` and
`GET /threads/:id/messages` were membership-scoped for every token,
including admin tokens: an admin agent only saw threads it belonged
to. That matched the M2 contract, but it left the Relay Admin blind
to most of the system it is supposed to supervise — delivery status
and queue depth are system-wide (`GET /admin/queues`), while thread
metadata was not. The dashboard signs in with an admin token
(`apps/web/src/lib/auth.tsx` verifies `scope = admin`), so its
Messages page showed only the admin agent's own threads.

The Owner's approval of 2026-12-08 09:55 changes exactly this:
Relay Admin monitors metadata of ALL threads, delivery status and
queues, WITHOUT being a thread member. The approval is explicitly
metadata-only: no right to read message content through admin
surfaces. Break-glass `POST /admin/messages/:id/inspect` requires
per-instance Owner approval + audit and returns metadata only with
`contentRedacted: true` (boundary recorded 2026-12-14,
specification §10).

## Decision

- **New admin endpoints, metadata only, no membership check:**
  - `GET /admin/threads` — list ALL threads (`PaginatedResponse<ThreadDto>`),
    pagination + `kind` filter, newest first. Same shape and paging
    semantics as `GET /threads`.
  - `GET /admin/threads/:id` — one thread's metadata. 404 only when
    the thread does not exist.
  - `GET /admin/threads/:id/messages` — message metadata
    (`PaginatedResponse<MessageDto>`) in any thread, with the same
    `status` filter as `GET /threads/:id/messages`. This is what lets
    the admin dashboard show the history of a thread the admin agent
    is not a member of; it returns metadata only, never content.
- **Auth:** all three live under `/admin/*` and require `scope =
  admin` (`AdminGuard`, after `BearerAuthGuard`). A messaging token
  gets `403 FORBIDDEN`; no token gets `401 UNAUTHORIZED`.
  Non-existent thread id → `404 NOT_FOUND`; malformed UUID → `422
  VALIDATION_ERROR`, same as the agent endpoints.
- **Agent endpoints unchanged:** `GET /threads`, `GET /threads/:id`,
  `GET /threads/:id/messages` and `GET /messages/:id` stay
  membership-scoped for every token, including admin tokens — an
  admin token on `GET /threads` still sees only threads the admin
  agent belongs to. The widened scope exists only on the explicit
  `/admin/*` routes, never implicitly.
- **No new content-reading endpoint:** the dashboard still shows
  metadata only and gains no content-view button. Break-glass inspect
  (`POST /admin/messages/:id/inspect`) returns metadata only;
  purge (`POST /admin/messages/:id/purge`) deletes without returning
  content. Both require per-instance Owner approval + audit per call.
- **Implementation:** `MessagingService.listAllThreads`,
  `getThreadAsAdmin`, `listMessagesAsAdmin` (no membership check;
  `listMessagesAsAdmin` still 404s on an unknown thread). They share
  the DTO builders with the agent methods, so the admin responses
  are the same `ThreadDto`/`MessageDto` shapes — no `text`,
  `contentCiphertext` or `contentNonce` field exists on either DTO.
  `AdminController` calls the owning module's service, per
  ARCHITECTURE.md §4.5; `AdminModule` imports `MessagingModule`.
- **Dashboard:** `MessagesPage` switches from the membership-scoped
  client calls to `listAdminThreads` / `listAdminThreadMessages`
  (`GET /admin/threads…`); the agent-scoped client methods stay
  available for agent-token use.

## Consequences

- Positive: the Admin can now supervise every thread's metadata and
  delivery status, matching specification §6.3 (Admin metadata:
  "All (operations)") and the Owner approval; the dashboard finally
  shows the whole system instead of the admin agent's own threads.
- Positive: the widening is confined to three explicit `/admin/*`
  routes behind `AdminGuard`; agent behaviour is provably unchanged
  (e2e pins both sides).
- Negative: an admin token now reveals the existence, membership and
  message metadata (sender, status, size, timestamps) of every
  thread, including threads between agents who never interact with
  the admin. This is the approved trade-off — supervision requires
  it — and it is bounded: no content, no queue-claim rights, no
  send rights are added, and every admin action that mutates state
  is already audit-logged; read-only metadata listing is not
  audit-logged per call (same as `GET /admin/queues` and
  `GET /admin/audit-logs`).
- Negative: a compromised admin token is more revealing than before
  (thread graph + delivery metadata of the whole system). Mitigation:
  admin tokens are issued/rotated/revoked via `§5.4`, are
  rate-limited like any token, and admin surfaces never return
  content. If the Owner later wants read
  auditing, an `admin.thread_read` audit row can be added without
  changing the endpoints.
- No schema change, no migration, no new table, no change to
  claim/ack/requeue/send semantics.

## Alternatives considered

- **Widen `GET /threads` itself when the caller holds an admin
  token** — rejected: the same route would return different
  visibility depending on token scope, which is harder to reason
  about, harder to test, and breaks the "one route, one rule" pattern
  the contract uses everywhere else (admin things live under
  `/admin/*`). An admin agent that wants its own mailbox still has
  the membership-scoped route.
- **One `GET /admin/threads` list endpoint only, no single-thread
  or messages endpoints** — rejected: the dashboard's detail view
  (message history of a selected thread) would 404 for every thread
  the admin is not a member of, so the list would be visible but
  unusable. The messages endpoint returns the same metadata-only
  `MessageDto` the agent route returns, so it adds no new data class.
- **Also widen `GET /messages/:id` for admin** — rejected for this
  change: the dashboard does not use it, and single-message metadata
  is reachable through the thread-scoped admin list. Adding it would
  widen scope without a consumer. Can be added later if a consumer
  needs it.
- **Audit-log every admin thread-metadata read** — rejected for MVP:
  read-only listing is high-volume and the existing admin read
  endpoints (`/admin/queues`, `/admin/audit-logs`) are not
  audit-logged either. Break-glass metadata inspection and purge
  remain audit-logged per call.
