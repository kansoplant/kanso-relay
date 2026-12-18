# M9 Slice 0 — Better Auth spike report (round 3, Codex round-2 findings fixed)

Date: 2026-12-18. Pinned: **better-auth 1.7.30**, NestJS **11.2.12**
(repo lockfile resolution of `^11.1.0`), Express **5.2.1**, TypeORM
**0.3.31**, pg **8.23.1** — repo stack, with `package-lock.json`.
Isolated spike only: in-memory adapter + mock OIDC simulating Google,
simulated accounts, sink mail, embedded PostgreSQL 18.1 on loopback,
no trial data, nothing deployed. Owner authorised running this branch
2026-12-18 12:04 ICT and its latest head 12:23 ICT.

Runners (fail-closed: exit 1 on any deviation from expected outcome,
including expected native-library FAILs; demonstrated deviations=7 →
exit 1 during development):

- `node evidence.mjs` — parent-boundary runner: spawns `run.mjs`
  (57 checks), captures all child stdout+stderr, rescans everything
  (below); deviations=0, exit 0. `node run.mjs` alone still works but
  its scan covers only its own emitted lines.
- `node pg-migration.mjs` — 6 checks, deviations=0, exit 0.
  Host quirks: embedded PG runs as its own user, so on this host the
  identical copy was run from `/tmp` (workspace is noexec for that user),
  `en_US.UTF-8` locale had to be generated, and the script sets
  `process.umask(0o022)` so the PG password file is readable by that user.

Output hygiene (Codex P1): allowlist-only evidence (check names, exact
statuses, counts, booleans); servers bind `127.0.0.1` only. The
in-process scan in `run.mjs` covers only lines the runner emits, so
library output (Better Auth `ERROR` lines go straight to stderr) is
captured at the parent boundary by `evidence.mjs`: it spawns the
runner, captures all stdout+stderr, receives the tracked-secret
manifest over private fd 3 (never stdout/stderr), and scans every
captured byte for exact secret values (42 deduped: session tokens,
OAuth state/code/URL, TOTP secret, passwords) plus secret patterns
(session-cookie value, `otpauth://`, `secret=`/`state=`/`code=` params,
Bearer, set-cookie, password/auth-secret literals). Result:
capturedStdoutLines=59, capturedStderrLines=2, betterAuthErrorLines=2
(invalid-origin + signup_disabled — library lines proven inside the
capture), leakedStdout=0, leakedStderr=0, patternHits=0. Captured
streams are re-emitted only fail-closed: the fd 3 manifest must be
received, parsed and validated (array of ≥10 distinct secret strings),
the scan must be clean, and the child must exit 0. A missing,
unparseable or invalid manifest, any leak, or a failed child suppresses
the streams, prints counts only, and exits 1 — a pattern-only "clean"
result without a manifest proves nothing. Proven every run by a
self-test child that emits an unpatterned planted secret and closes
without writing fd 3: scan stays pattern-clean yet re-emission is
suppressed. Scanner self-test with planted secrets also runs every
time. Old `spike*.mjs` scripts that printed session/OAuth
material are stubbed out and throw if run.

## Verdict: CONDITIONAL GO — only with the three Relay wrappers (now proven) + Owner session-token exception

## Criteria matrix (honest status)

| # | Criterion | Native library | With Relay wrapper | Evidence |
|---|---|---|---|---|
| 1 | One person two methods; stranger Google creates nothing; free sign-up blocked | PASS (mock) | — | run.mjs: same-email links 1 user/2 accounts; stranger `signup_disabled`, users=1; sign-up 404 allowlist + server API blocked. Real Google NOT RUN (no real credentials). |
| 2 | Hash-only session token at rest | **FAIL** | not built (by decision) | `storedEqualsCookieToken=true`. Exception proposal below; Owner decision required. |
| 3 | Immediate revocation, no stale cache | PASS | — | cookieCache off, no `session_data`; revoke → next request no user. |
| 4 | Absolute expiry cap | **FAIL** (idle refresh extends past created+30d) | **PASS** | Wrapper 1 middleware on auth+Relay routes, fake clock: past cap → 401 on `/api/auth/get-session` and `/relay/me`, session revoked; fresh sign-in positive control. |
| 5 | Step-up freshness + lifecycle | PARTIAL (`freshAge` only) | **PASS** | Wrapper 2 Relay record keyed by session id + user + role snapshot; fresh 200, +6min 403, renewal 200; wrong code 401, header/body claims 403. Lifecycle proven round 3: session A proof does not leak to session B; demote/promote clears proofs (no inherited proof after promotion, re-step-up required); revoke clears proof and reuse 401; rotation/re-login session carries no proof until step-up; verify-totp session rotation binds proof to the post-rotation session id. Invalidation layer: Relay store (`clearStepUp` on revoke/sign-out/absolute-expiry, `setRole` clears all user proofs). |
| 6 | TOTP mandatory incl. privileged Google + Google-only enrollment | **FAIL** (Google session issued, no TOTP) | **PASS** | Wrapper 3 gate: privileged Google session 403 until Relay step-up, then 200 role=owner; password sign-in library-gated (`twoFactorRedirect=true`). Round 3 P1: pinned library `allowPasswordless: true` — Google-only admin (accounts=[mockgoogle], no credential) enrolls TOTP with no password (200, 10 backup/recovery codes issued), while credential owner still must present password (`get-totp-uri` no password 400, with password 200), so passwordless does not weaken credential users. Relay enroll-only restriction: privileged session without verified TOTP gets 403 `totp_enrollment_required` on Relay routes and non-enrollment auth routes, wrong code 401 and still enroll-only, correct code opens authority role=admin. No MFA waiver, no arbitrary routes (allowlist unchanged except `get-totp-uri`). `setPassword` is server-only in 1.7.30 (no HTTP route), not needed given allowPasswordless. |
| 7 | Route inventory + negative tests; role not from client | PARTIAL | **PASS** (allowlist) | 41 `auth.api` endpoints inventoried by name; 7 non-allowlisted routes exact 404; origin 403; cookie HttpOnly/Secure/SameSite=Lax. Real nginx/Cloudflare chain NOT RUN. |
| 8 | TypeORM migrations, synchronize off | PARTIAL | **PASS** (embedded PG) | pg-migration.mjs: compiled PG dialect 10 statements; TypeORM migration up creates 5 auth tables + row roundtrip; down drops them; `synchronize=false`. Embedded PG is 18.1 while trial runs PostgreSQL 16: PG16 compatibility check on the exact target version is mandatory before any deploy. Trial/production PG NOT RUN. |

NestJS integration on repo versions: handler on Express adapter,
`bodyParser:false`, trust-proxy forwarded IP/proto verified. Behind real
nginx/Cloudflare: NOT RUN (Slice 1 gate).

## The three Relay wrappers (wrappers.mjs, proven above)

1. **Absolute expiry** — middleware resolves session on every auth/Relay
   route; `createdAt + 30d` cap rejects 401 and revokes, entry routes
   (sign-in/callback/reset) revoke silently and continue so nobody is
   locked out of signing in fresh.
2. **Step-up binding** — Relay record `sessionId -> {at, method, userId,
   role}` written only after library TOTP verify succeeds via
   `/relay/step-up`, bound to the post-rotation session id; sensitive
   routes require age ≤ 5 min, same user, same role. Client claims never
   read. Relay store is the invalidation layer: revoke/sign-out/absolute
   expiry clears the session proof, any role change clears all the user's
   proofs.
3. **Privileged gate + enroll-only** — Owner/admin (role from Relay store,
   never client) need fresh step-up whatever the sign-in method;
   participant unaffected. Privileged without verified TOTP is enroll-only:
   only enable/verify-totp/get-session/sign-out/step-up routes reachable,
   everything else 403 `totp_enrollment_required`, zero authority until
   enrollment verify succeeds.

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
(ii) three Relay wrappers incl. enroll-only restriction and step-up
lifecycle invalidation as Slice 1 scope, with `allowPasswordless: true`
for Google-only privileged enrollment; (iii) real-Google and
nginx/Cloudflare verification as Slice 1 gates (NOT RUN here — Owner
deferral decision required); (iv) PG16 target-version compatibility
check before deploy.
