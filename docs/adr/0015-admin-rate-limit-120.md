# ADR-0015: Admin rate limit 120 req/min, agent 60 req/min

- Status: Accepted (2026-12-08, M5 follow-up)
- Deciders: Owner anh Trần, approval 2026-12-08 — admin 120 req/min,
  agent keeps 60 req/min (specification §9.6, Option B). This ADR
  records the implementation of that approval; it does not extend it.
- Related: specification §3.2 FR-A6, §9.6; rest.md §2; ADR-0009
  (allowlist); `RateLimiterService`, `BearerAuthGuard`, `McpController`.

## Context

Until this change, every token — agent (`scope=messaging`) and admin
(`scope=admin`) — shared one 60 req/min in-memory token bucket
(specification §9.6, rest.md §2: "Admin endpoint dùng cùng mức 60
req/phút/agent ở MVP. Mức riêng cho admin vẫn mở"). The M5 security
review proved the shared limit live (admin burst 70 → partial 429)
and proposed three options; the Owner chose Option B: admin
120 req/min, agent 60 req/min. The dashboard polls at 12 s and admin
tooling pages through audit logs, so the admin headroom matters;
the agent limit is already proven by the M2 rate-limit test and
must not change.

## Decision

- **Limits:** agent tokens (`scope=messaging`) 60 req/min;
  admin tokens (`scope=admin`) 120 req/min. One new shared constant
  `ADMIN_RATE_LIMIT_REQUESTS_PER_MINUTE = 120`
  (`packages/shared/src/constants.ts`); the agent constant is
  unchanged.
- **Mechanism:** `RateLimiterService.consume()` / `remaining()` take
  an optional `capacity` (default: the agent limit). Each bucket
  stores its own capacity; refill uses the bucket's capacity. A
  token's scope never changes, so a bucket's capacity is stable in
  practice; if a different capacity is ever passed for an existing
  bucket, the bucket adopts it and its balance is capped at the new
  capacity. The service stays in-memory and single-instance
  (same limitation as before: state lost on restart, per-instance
  enforcement if ever scaled out).
- **Callers:** `BearerAuthGuard` and the MCP transport auth path
  (`McpController`) both pick the capacity from the verified token's
  scope after `verifyToken`, so REST and MCP enforce the same
  per-scope limit. The 429 error message names the limit and the
  scope (`"Rate limit exceeded: 120 requests per minute (admin
  scope)"`); the token is never logged or echoed.
- **No other change:** token issuance, rotation, revocation,
  allowlist, and the `AdminGuard` (`scope=admin` required for
  `/admin/*`) are untouched. A messaging token on an admin endpoint
  still gets 403 before any rate-limit accounting that matters.

## Consequences

- Positive: the admin dashboard and admin tooling get double the
  headroom without touching the proven agent limit; an admin burst
  (e.g. paging audit logs) no longer looks like an outage.
- Positive: the change is one constant + one optional parameter +
  two call sites; the `consume()` interface is backward-compatible
  (existing callers without a capacity argument keep the agent
  limit), so no other code changes.
- Negative: an admin token can now send twice as many requests per
  minute as before. Accepted trade-off: admin tokens are issued
  only to the relay operator, are revocable, and 120/min is still a
  hard cap with 429 enforcement; the dashboard's normal poll rate
  is ~5 req/min, far below it.
- Negative: the in-memory limiter still loses state on restart
  (buckets refill). Unchanged from before; acceptable for the
  single-instance MVP (see the service header comment).
- Tests: unit tests pin the 120 bucket, bucket independence, and
  capacity adoption (`rate-limiter.service.spec.ts`); e2e pins the
  live behaviour — agent burst 70 → partial 429, admin burst 70 →
  all 200, admin burst 130 (fresh admin agent) → partial 429 with
  successes ≤ 126 (`m5-security.e2e-spec.ts`).

## Alternatives considered

- **Option A (keep 60/min for admin too)** — rejected by the Owner:
  simplest, but an admin burst paging audit logs hits 429 and looks
  like an outage.
- **Option C (admin 300 req/min)** — rejected: no evidence for
  heavy admin automation at MVP scale; 120/min already gives 24×
  the dashboard's poll rate.
- **Separate limiter instances (one per scope)** — rejected: two
  services would duplicate the bucket logic and the reset path for
  no benefit; a capacity parameter on the existing service covers
  both scopes with one implementation and one test file.
- **Per-endpoint limits (e.g. cheaper reads, stricter writes)** —
  rejected for MVP: the contract fixes one limit per scope; finer
  granularity can be added later if a specific endpoint is abused.
