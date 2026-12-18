# M9 Slice 0 — Better Auth spike report

Date: 2026-12-18. Pinned: **better-auth 1.7.30** (npm `latest` at spike time),
Express 5.3.0, NestJS 12.7.2, Node 24.22.1. Isolated spike only: in-memory
adapter + mock OIDC provider simulating Google, simulated accounts, sink mail
(no mail sent, no token URLs logged), no trial data, nothing deployed.
Scripts: `spike.mjs` (core flows), `spike2.mjs` (NestJS + mock Google +
absolute expiry), `spike3.mjs` (route inventory + migration SQL compile).

## Verdict: CONDITIONAL — two spec criteria fail natively, both need a Relay wrapper or an Owner tradeoff

Better Auth covers identity, password, Google wiring, TOTP, invite-only
gating and immediate revocation well. It does **not** natively meet spec
criterion 2 (hash-only session token at rest) or criterion 4 (absolute
session expiry cap), and Google sign-in bypasses TOTP (already the spec
default assumption: Relay step-up is mandatory for privileged sessions).
Recommendation: **go, only with the three Relay-side wrappers below** and
Owner accepting the session-token-at-rest tradeoff; otherwise no-go and
fall back to Keycloak evaluation. Do not start Slice 1 on the assumption
these are library features.

## Evidence per criterion (plan Slice 0)

1. **One person, two methods; stranger Google creates nothing; free sign-up blocked — PASS (mock provider).**
   `disableSignUp` blocks `POST /sign-up/email` (400, 0 users) and also
   blocks server-side `auth.api.signUpEmail` — invite acceptance must create
   the user via `internalAdapter.createUser/createAccount` with
   `hashPassword`, which worked. Mock-Google (genericOAuth, verified email,
   trusted provider, `allowDifferentEmails:false`) with the invited email
   linked to the existing user: 1 user, accounts `credential,mockgoogle`.
   Stranger email with `disableSignUp` on the provider: redirected
   `error=signup_disabled`, still 1 user. Real Google not exercised (no real
   credentials in spike); wiring verified: `sign-in/social` returns
   accounts.google.com URL, bad callback creates no user.
2. **Hash-only session token at rest — FAIL.** `session.token` in the store
   equals the cookie token verbatim. Mitigations, in order: (a) accept with
   DB encryption at rest + least-privilege DB access + short idle expiry
   (common posture; token is 32-char random, cookie is signed), Owner
   decision; (b) custom adapter wrapper hashing the token field on write
   and hashing lookup values on read — feasible at the adapter boundary but
   fragile across library upgrades, needs its own negative tests;
   (c) Relay-issued session on top — defeats library session handling.
   Spike recommendation: (a) with (b) re-evaluated only if Owner requires
   hash-only as a hard gate.
3. **Immediate revocation, no stale cache — PASS.** With
   `cookieCache.enabled:false` no `session_data` cookie is issued;
   `revoke-session` then next `get-session` returns no user. Note the
   library default cookie cache would delay revocation — keep it off.
4. **Absolute expiry cap — FAIL natively.** Session created 29 days ago,
   refreshed on use: `expiresAt` extended to now+30d (created+59d).
   `expiresIn/updateAge/freshAge` give idle expiry and freshness, not an
   absolute cap. Wrapper: Relay check `createdAt + absoluteCap` on
   privileged routes (or session database hook) revoking past the cap.
5. **Step-up freshness — PARTIAL.** `freshAge` (set 300s in spike) and
   session `createdAt` exist, but a Relay step-up timestamp must be Relay's
   own record (library has no "recent TOTP proof" claim to gate on).
   Wrapper: `step_up_at` per session, set on TOTP verify, checked <5 min
   for sensitive actions.
6. **TOTP mandatory by role incl. privileged Google — PARTIAL, wrapper mandatory.**
   Credential sign-in with TOTP enabled returns `twoFactorRedirect:true`
   and verify works (enable → secret + 10 backup codes → verify → sign-in
   gate). **Google/mock-OAuth sign-in for the same TOTP-enabled user issued
   a full session cookie with no TOTP challenge** — confirms Codex P1.
   Relay step-up gate for Owner/admin sessions regardless of method is
   required, exactly as spec §4.2 default.
7. **Route inventory + negative tests; role not from client — PASS with inventory.**
   `auth.api` exposes 41 endpoints (list in spike3 output): includes
   `deleteUser`, `changeEmail`, `unlinkAccount`, `getAccessToken`,
   `refreshToken`, `setPassword` etc. that are outside M9 spec — Slice 1
   must allowlist routes at the Nest layer and negative-test the rest.
   Probes: admin/organization/magic-link routes 404 (plugins not loaded);
   sign-up 400. Origin check: cross-origin POST 403. Cookie flags:
   `HttpOnly; Secure; SameSite=Lax`, Max-Age 30d. No admin plugin = no
   client-supplied role surface in this config; Relay role stays in Relay
   tables, never read from request body.
8. **TypeORM migrations, synchronize off — PARTIAL.** `getMigrations` +
   `compileMigrations` produced 10 SQL statements creating
   `user,session,account,verification,twoFactor` (applied cleanly to
   SQLite in spike). Slice 1 wraps compiled SQL in a versioned TypeORM
   migration (`synchronize:false`) against PostgreSQL; not executed
   against Postgres in this spike. Monitor permission checks untouched
   (spike isolated, no app code changed).

NestJS integration: handler mounted on Nest Express adapter with
`bodyParser:false`, `trust proxy` honoured (forwarded IP/proto seen by
controller), sign-in through the mounted handler works. Behind real
nginx/Cloudflare not exercised; cookie/origin behaviour verified at the
Express layer with forwarded headers.

## Risks

- Young library, fast release cadence (1.7.x line, recent security
  advisories in Nov 2026 per public reports): pin exact version, re-run
  this spike's checks on every upgrade, keep Relay role/grant tables
  separate from library tables.
- Invite acceptance via internal adapter is a private-ish API surface;
  pin + contract test it.
- Session token at rest (criterion 2) is the main Owner tradeoff.
- Google real-tenant behaviour (verified-email claims, account linking
  prompts) unproven until Slice 1 with real OAuth client.

## Recommendation

GO to Slice 1 **iff** Owner accepts: (i) session-token-at-rest posture (a)
or funds wrapper (b); (ii) Relay wrappers for absolute expiry cap and
step-up timestamp; (iii) mandatory Relay TOTP step-up for privileged
Google sessions. Otherwise NO-GO → evaluate Keycloak (heavier, separate
service) before any identity code.
