# KANSO Relay — Management Dashboard

Web dashboard for operating the relay (`apps/web`, React 18 + Vite 6 +
Tailwind 3 + shadcn-style components). Milestone 4.

Audience: admin operators (Hanah as Chief Agent) and developers working
on the dashboard. This guide covers the **development** dashboard only;
production deployment is M5.

Related: `docs/api/rest.md` (the API the dashboard calls),
`docs/specification.md` §3.4 (dashboard scope),
`docs/deployment/development.md` (full local dev setup, API + database).

## 1. Running the dashboard (dev)

Prerequisites: Node 22, pnpm 9.15.4, and the API running with PostgreSQL
(see `docs/deployment/development.md` — `docker compose up -d postgres`,
then `pnpm --filter @kanso-relay/api start:dev`, API on
`http://localhost:3000`).

```bash
pnpm install
pnpm --filter @kanso-relay/web dev   # Vite, http://localhost:5173
```

API base URL: the dashboard reads `VITE_API_URL` (see
`apps/web/src/lib/api.ts`, `getApiBaseUrl`). Leave it unset in dev —
Vite proxies `/health`, `/me`, `/admin`, `/queue`, `/threads` and
`/messages` to `http://localhost:3000` (see `apps/web/vite.config.ts`),
so no CORS setup is needed. To point at a remote API instead:

```bash
VITE_API_URL=https://<relay-host> pnpm --filter @kanso-relay/web dev
```

Build / check:

```bash
pnpm --filter @kanso-relay/web test    # Vitest + Testing Library
pnpm --filter @kanso-relay/web build   # tsc + vite build
pnpm lint                              # repo-wide, from the repo root
```

## 2. Logging in with an admin or viewer token

The dashboard has no username/password login. An admin may enter an
admin-scoped Bearer token for the management shell; a human enters their
Owner-issued `kv_` viewer token for the separate read-only Messages and
Monitor shell.

Rules:

- The token is typed in by hand, per session. It is **never baked into
  the bundle**, never written to a file, and never logged. It lives in
  `sessionStorage` only under the separate admin or viewer key.
- Login verifies with `GET /me`. Admin scope opens the management shell;
  viewer scope opens only Messages/Monitor. Agent messaging tokens are
  rejected. Viewer credentials cannot use queue, mutation, MCP, or admin
  content routes.
- If the token is revoked, expired, or belongs to a suspended agent,
  the API returns `401`/`403`; the client drops the session and returns
  to the login screen — the error is shown, never the token itself.
- Rotate the admin token every 90 days (specification FR-A5) from the
  Tokens page; after rotation, log in again with the new token.
- The Owner issues and revokes viewer credentials through
  `/admin/viewer-tokens/*`; Monitor grants are per thread and audited.
  `RELAY_OWNER_AGENT_ID` must match the Owner admin identity for these
  routes to be available. The admin shell and inspect endpoint remain
  metadata-only.

## 3. Pages

The dashboard is mounted by the App shell (`src/components/layout/AppShell.tsx`:
sidebar + topbar; fixed sidebar ≥1024 px, overlay drawer on narrow
screens). Nav: Overview / Messages / Queues / Connections / Security.
Operator identity (`GET /me`) and log out live in the sidebar footer.
Routing is plain state — no router dependency. Pages refresh by REST
polling (no WebSocket, ADR-0008).

### Overview

`src/pages/OverviewPage.tsx`. Polls every 12 s (polling pauses while the
tab is hidden — see `src/lib/use-poll.ts`).

- **System health** — `GET /health`: status, version, uptime, database,
  last check. Badge: Healthy / Degraded.
- **Counts** — active / suspended agents (`GET /admin/agents`,
  `limit=1` per status, totals only), pending / claimed / dead-letter
  (`GET /admin/queues`).
- **Queue depth by agent** — `GET /admin/queues` `byAgent`.
- **Recent errors & retries** — `GET /admin/audit-logs` filtered to
  `queue.dead_letter`, `queue.requeue_expired`, `auth.failed`
  (metadata only).

### Messages

`src/pages/MessagesPage.tsx` (Worker B, M4).

- **Thread list** — `GET /threads`, dm/group filter, pagination.
- **Thread detail + message history** — `GET /threads/:threadId/messages`,
  status filter, pagination. Metadata only (sender, status,
  `contentSizeBytes`, timestamps) — no content view, no send form
  (sending from the dashboard is not part of M4).
- **Member-scoped:** `GET /threads` only returns threads the signed-in
  admin agent belongs to (rest.md §5.5). The page therefore shows only
  the admin's own conversations — the shell must not assume the admin
  sees every conversation. Making all threads visible to an admin would
  be an API change outside M4.

### Queues

`src/pages/QueuesPage.tsx` (Worker B, M4).

- **System depth** — `GET /admin/queues`: totals + per-agent breakdown.
- **Dead-letter list** — `GET /admin/queues/dead-letter` (metadata only).
- **Requeue** — `POST /queue/requeue-expired` behind an explicit inline
  confirmation. Auto-refresh by polling every 12 s (no WebSocket,
  ADR-0008).

### Connections

`src/pages/ConnectionsPage.tsx` (Worker A, M4).

- **List** — `GET /admin/agents`, 10 per page, status filter (All /
  Active / Suspended tabs), server-side pagination.
- **Detail** — shows id, handle, display name, status, created / updated.
- **Suspend / reactivate** — `PATCH /admin/agents/:id` behind an explicit
  two-step confirmation. Suspending blocks the agent's tokens
  immediately; the change is recorded in the server audit log
  (`agent.suspend`). The detail stays open after the change so the
  confirmation notice is not lost when the agent leaves the current
  page. There is no delete in MVP — suspend + token revoke is the
  removal path. Token management for an agent lives under Security.

### Security

`src/pages/security/` (Worker C, M4), three tabs mounted as
`SecurityPage`:

#### Tokens

- Lists tokens of the selected agent (`GET /admin/agents/:agentId/tokens`).
  Only **metadata + prefix** (e.g. `kr_9f2c`) are shown — never a hash,
  never an old plaintext.
- **Issue token** (`POST /admin/agents/:agentId/tokens`): pick a scope
  (`messaging` / `admin`) and an optional expiry. The new plaintext
  appears **exactly once** in a highlighted banner: copy it, store it
  safely, then press "I saved it — hide token". Dismissing removes it
  from the page; it cannot be shown again.
- **Rotate** (`POST /admin/tokens/:tokenId/rotate`): issues a new token
  (shown once, same banner) and immediately revokes the old one.
  Confirmation required.
- **Revoke** (`POST /admin/tokens/:tokenId/revoke`): immediate,
  idempotent — revoking an already-revoked token is a no-op.
  Confirmation required.

#### Allowlist

- Lists rows (`GET /admin/allowlist`), filterable by sender; add a row
  (`POST /admin/allowlist`, sender + recipient selects); remove a row
  (`DELETE /admin/allowlist/:senderId/:recipientId`, confirmation
  required, idempotent).
- **Default-open semantics (ADR-0009)**, shown on the page: a sender
  with no allowlist rows may message every active agent; once it has
  at least one row, only listed recipients may be messaged. A suspended
  recipient can never be messaged, and an agent can never message
  itself. Removing a sender's last row makes that sender default-open
  again.

#### Audit log

- Lists records (`GET /admin/audit-logs`) with filters for actor,
  action, target type, and from/to time, paginated (50 per page).
- **Metadata only**: the API never returns message content or token
  plaintext in audit records, and the page renders `metadata` as opaque
  JSON. Retention is 30 days.

## 4. Design system (Worker A, M4)

### Principles

- **Neutral base, one accent.** Surfaces are white / neutral; the only
  brand colour is a restrained green (`--primary`, green-700) for primary
  actions and the active nav/tab indicator. Status is the only other
  colour in the UI (ok / warn / error) and always pairs with a text
  label — colour is never the only signal.
- **No decoration.** No extra cards, colours or decorative elements.
  Numbers use tabular figures (`.tnum`) so polled values do not jump.
- **Consistent states.** Every page renders the same loading / error /
  empty states from `src/components/page-state.tsx` (`PageLoading`,
  `PageError`, `PageEmpty`) instead of inventing its own.

### Tokens

Tokens live in `apps/web/src/index.css` (`:root` CSS variables, RGB
channels so Tailwind opacity modifiers keep working) and are mapped to
Tailwind in `apps/web/tailwind.config.js`:

| Token | Value | Use |
|---|---|---|
| `--background` / `--foreground` | white / neutral-900 | Page background / primary text |
| `--card` | white | Card surface |
| `--muted` / `--muted-foreground` | neutral-100 / neutral-600 | Quiet surfaces / secondary text |
| `--border` | neutral-200 | Borders, dividers |
| `--primary` / `--primary-hover` | green-700 / green-800 | Primary action, active indicator |
| `--success` / `--success-bg` | green-700 / green-50 | Healthy status |
| `--warning` / `--warning-bg` | amber-700 / amber-50 | Degraded / suspended |
| `--destructive` / `--destructive-bg` | red-700 / red-50 | Errors, destructive actions |
| `--radius` | `0.5rem` | Corner radius (`lg` / `md` / `sm` derive from it) |

Typography: system sans stack (`ui-sans-serif, system-ui, …`); base
`text-sm` for body, `text-xl` page titles, `text-xs` secondary text.
Spacing follows the Tailwind 4 px scale; page content is capped at
`max-w-6xl`.

### Components

Shared primitives in `src/components/ui/` (shadcn-style, `cva` variants,
`cn()` from `src/lib/utils.ts`): `button` (M1 scaffold), `card`,
`badge`, `table`, `skeleton`, `alert`, `tabs`, plus `Spinner`.

- `tabs` is hand-rolled (no Radix dependency): `@radix-ui/react-tabs`
  is not installed, so this component implements the same
  `value` / `onValueChange` / `items` API without it. If a later worker
  adds the Radix package, swap the internals without changing call sites.
- `badge` variants: `neutral`, `success`, `warning`, `destructive`,
  `primary`; optional `dot` for a filled status dot.

## 5. Security notes

- **No message content on any dashboard screen** (acceptance criterion
  A14). Messages, queues and history show metadata only — ids, handles,
  status, sizes, timestamps.
- **Break-glass is deliberately absent from the dashboard in M4.**
  `POST /admin/messages/:id/inspect` exists only as an API endpoint
  (rest.md §5.8) for incident debugging with Owner approval per use
  and a mandatory reason, audit-logged. There is intentionally **no
  button in the dashboard** to view message content, and no bulk-view
  endpoint. The same applies to `POST /admin/messages/:id/purge`. The
  API client does not implement either endpoint.
- The dashboard makes **no exactly-once claim** anywhere (code, docs,
  UI). The relay guarantees at-least-once delivery with idempotent
  processing (`ARCHITECTURE.md` §5).
- No WebSocket is used (ADR-0008). The dashboard polls the REST API.
- Test data is simulated only. No real agent token, no real message
  content, and no full sample token in tests, fixtures or docs — the
  one-time token shown in tests is the placeholder
  `MOCK-ONE-TIME-TOKEN`, not a real token.

## 6. Responsive behaviour

Layout is responsive by class: the sidebar is fixed from the `lg`
breakpoint and becomes an overlay drawer below it; the Security tab nav
is a horizontally scrollable row on narrow screens; forms stack on
mobile (`grid-cols-1`) and split from `md`/`lg`; tables scroll
horizontally inside `overflow-x-auto` wrappers. This is verified by
render-level tests (viewport 360 px + class assertions) — **not yet in
a real browser**; a real-browser responsive check is still open for
the M4 coordinator (see `docs/benchmark/milestone-4.md`).
