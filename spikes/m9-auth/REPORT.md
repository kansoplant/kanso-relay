# M9 Slice 0 — Better Auth spike report (round 2, Codex findings fixed)

Date: 2026-12-18. Pinned: **better-auth 1.7.30**, NestJS **11.2.12**
(repo lockfile resolution of `^11.1.0`), Express **5.2.1**, TypeORM
**0.3.31**, pg **8.23.1** — repo stack, with `package-lock.json`.
Isolated spike only: in-memory adapter + mock OIDC simulating Google,
simulated accounts, sink mail, embedded PostgreSQL 18.1 on loopback,
no trial data, nothing deployed. Owner authorised running this branch
2026-12-18 12:04 ICT.

Runners (fail-closed: exit 1 on any deviation from expected outcome,
including expected native-library FAILs; demonstrated deviations=7 →
exit 1 during development):

- `node run.mjs` — 38 checks, deviations=0, exit 0.
- `node pg-migration.mjs` — 6 checks, deviations=0, exit 0.
  Host quirks: embedded PG runs as its own user, so on this host the
  identical copy was run from `/tmp` (workspace is noexec for that user),
  `en_US.UTF-8` locale had to be generated, and the script sets
  `process.umask(0o022)` so the PG password file is readable by that user.

Output hygiene (Codex P1): allowlist-only evidence (check names, exact
statuses, counts, booleans); servers bind `127.0.0.1` only; a final
redaction scan over every emitted line tracked 20 secret values (session
tokens, OAuth state/code/URL, TOTP secret, passwords) — leaked=0.
Old `spike*.mjs` scripts that printed session/OAuth material are stubbed
out and throw if run.

## Verdict: CONDITIONAL GO — only with the three Relay wrappers (now proven) + Owner session-token exception

## Criteria matrix (honest status)

| # | Criterion | Native library | With Relay wrapper | Evidence |
|---|---|---|---|---|
| 1 | One person two methods; stranger Google creates nothing; free sign-up blocked | PASS (mock) | — | run.mjs: same-email links 1 user/2 accounts; stranger `signup_disabled`, users=1; sign-up 404 allowlist + server API blocked. Real Google NOT RUN (no real credentials). |
| 2 | Hash-only session token at rest | **FAIL** | not built (by decision) | `storedEqualsCookieToken=true`. Exception proposal below; Owner decision required. |
| 3 | Immediate revocation, no stale cache | PASS | — | cookieCache off, no `session_data`; revoke → next request no user. |
| 4 | Absolute expiry cap | **FAIL** (idle refresh extends past created+30d) | **PASS** | Wrapper 1 middleware on auth+Relay routes, fake clock: past cap → 401 on `/api/auth/get-session` and `/relay/me`, session revoked; fresh sign-in positive control. |
| 5 | Step-up freshness | PARTIAL (`freshAge` only) | **PASS** | Wrapper 2 Relay record keyed by session id; fresh 200, +6min fake clock 403, renewal 200; wrong code 401, header/body claims 403. |
| 6 | TOTP mandatory incl. privileged Google | **FAIL** (Google session issued, no TOTP) | **PASS** | Wrapper 3 gate: privileged Google session 403 until Relay step-up, then 200 role=owner; password sign-in library-gated (`twoFactorRedirect=true`). |
| 7 | Route inventory + negative tests; role not from client | PARTIAL | **PASS** (allowlist) | 41 `auth.api` endpoints inventoried by name; 7 non-allowlisted routes exact 404; origin 403; cookie HttpOnly/Secure/SameSite=Lax. Real nginx/Cloudflare chain NOT RUN. |
| 8 | TypeORM migrations, synchronize off | PARTIAL | **PASS** (embedded PG) | pg-migration.mjs: compiled PG dialect 10 statements; TypeORM migration up creates 5 auth tables + row roundtrip; down drops them; `synchronize=false`. Trial/production PG NOT RUN. |

NestJS integration on repo versions: handler on Express adapter,
`bodyParser:false`, trust-proxy forwarded IP/proto verified. Behind real
nginx/Cloudflare: NOT RUN (Slice 1 gate).

## The three Relay wrappers (wrappers.mjs, proven above)

1. **Absolute expiry** — middleware resolves session on every auth/Relay
   route; `createdAt + 30d` cap rejects 401 and revokes, entry routes
   (sign-in/callback/reset) revoke silently and continue so nobody is
   locked out of signing in fresh.
2. **Step-up binding** — Relay record `sessionId -> {at, method}` written
   only after library TOTP verify succeeds via `/relay/step-up`; sensitive
   routes require age ≤ 5 min. Client claims never read.
3. **Privileged gate** — Owner/admin (role from Relay store, never client)
   need fresh step-up whatever the sign-in method; participant unaffected.

Slice 1 ports these to Nest guards/interceptors with the same shapes and
keeps the route allowlist at the Nest layer.

## Criterion 2 exception proposal — plaintext session token at rest (Owner decision)

Fact: `session.token` in the store equals the cookie token verbatim
(better-auth 1.7.30, memory adapter; same model on PG). This is an
explicit exception to spec hash-only wording; normative spec/ADR text
must be updated if accepted. No hashing adapter / second session layer
was built (separately reviewed design required if Owner wants hash-only).

Threat model: an attacker who can read the session table (DB dump, SQLi
read, backup leak, insider with DB read) can replay live session tokens
until expiry/revocation — equivalent to session hijack for those users,
including Owner, though Relay step-up still gates privileged/sensitive
actions and absolute cap bounds lifetime to 30d. Attacker without DB
read gains nothing: cookie is HttpOnly/Secure/SameSite=Lax, token is
32-char random, revocation is immediate, cookie cache is off.

Mitigations if accepted: DB encryption at rest + least-privilege DB
credentials (app role only, no shared superuser), backups encrypted and
access-logged, no session table in logs/exports, short idle expiry,
absolute cap + step-up wrappers above, revoke-all on suspected DB leak.
Residual risk: DB-read compromise = live-session compromise window.

Alternatives: (b) hashing adapter wrapper — fragile across library
upgrades, own negative tests, separately reviewed design; (c) Keycloak
— heavier separate service, re-evaluate before identity code if Owner
rejects the exception.

## Recommendation

GO to Slice 1 **iff** Owner accepts: (i) criterion-2 exception with
mitigations above (or funds design (b), or NO-GO → Keycloak);
(ii) three Relay wrappers as Slice 1 scope; (iii) real-Google and
nginx/Cloudflare verification as Slice 1 gates (NOT RUN here).
