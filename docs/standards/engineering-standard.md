# Engineering Standard

Status: **v1.2 — 2026-12-14** (v1.0 formalised 2026-12-08, reviewed
against KANSO Relay M1–M5 + WAKE-REUSE-2026-12-08 + post-MVP, main
`83bdfbd`; v1.1 adds ES-14–ES-20 from the independent technical
review remediation, Codex 2026-12-08, merged to main `09987e4`;
v1.2 adds ES-21–ES-22, Owner decision 2026-12-14, baseline audited
on main `b8c0a75` with the M6 delta recorded separately in ES-21).
Formerly DRAFT (main `fbe5b44`). This is a reusable template for future software
projects, not a project document. Each rule states **how** to do it and **how
to verify it**, and carries a layer label — **[Shared]**, **[Relay]**, or
**[Harness]** (see §1). Adapt the numbers (stack, TTLs, thresholds) per project; keep
the mechanisms. Where a rule cites a KANSO Relay source, the citation is the
evidence the rule works, not decoration.

## 1. Scope

Applies to every software project built by the team: backend service, web
dashboard, shell/native-hook components, and their tests. It governs
architecture, code, data, secrets, and decisions. Process (branches,
commits, review, merge) lives in `development-sop.md`; verification
thresholds live in `quality-gates.md`; repository automation lives in
`github-workflow.md`; failure handling lives in `recovery-sop.md`.

### Layer labels

Every rule carries one label:

- **[Shared]** — a general technical standard, reusable for any project
  as written (adapt the numbers, keep the mechanism).
- **[Relay]** — KANSO Relay experience: true in this project's context
  (its stack, scale, Owner decisions); reuse only after checking the
  context still applies.
- **[Harness]** — a working method or limit specific to the Muse
  harness (multi-agent coordination, hook polling, quota model); not a
  general standard, do not apply blindly to another project.

### Evidence snapshot (verified by git on main)

- At `fbe5b44` (benchmark snapshot): 113 commits, 28 merges, 335 files,
  15 ADR, 14,987 source lines / 4,828 test lines. Counting definitions:
  source = `.ts/.tsx/.mjs/.sh/.sql` files excluding test-named files
  (`.test.` / `.spec.` / `__tests__/` / `/test/` / `e2e`); test = unit
  `*.spec.ts` / `*.test.ts(x)` (4,109 lines) + hook `*.test.sh`
  (640) + `scripts/backup-rotate.test.sh` (79). E2E specs (4,655 lines)
  are counted in neither figure.
- At `83bdfbd` (this formalisation): 130 commits, 35 merges, 349 files,
  16 ADR (ADR-0016 added post-MVP), 15,417 source lines / 5,176 test
  lines by the same definitions (includes `apps/hook/fallback.test.sh`,
  348 lines, 52 checks).
- Rule count at v1.2: **57 unique rules** across the five standards
  documents (ES-22, SOP-13, QG-7, GW-7, RS×8). The v1.1 count was
  55 (ES-20, SOP-13, QG-7, GW-7, RS×8). The figure "75 rules" in the
  earlier draft report was wrong and is not used anywhere in these
  documents.

## 2. Architecture

### ES-1 — Modular Monolith first; extract only on proven need

**Layer: [Shared]** — general architecture standard; the stack and
thresholds are per-project parameters.

- **Rule.** Start as one deployable service, internally divided into
  modules with explicit ownership and boundaries (one owner per table,
  one owner per module). Do **not** start with microservices, Redis,
  Kubernetes, or HA.
- **How.** Record the choice in an ADR at project start (see ES-9).
  A module may be extracted into a separate service later only via a
  new ADR that cites measured need (load, failure isolation, team
  size) — never on speculation.
- **Verify.** `ARCHITECTURE.md` (or equivalent) lists every module,
  its tables, and its public interface; a review can point at any
  cross-module write and call it a violation.
- **Source.** KANSO Relay ADR-0001 (Modular Monolith). The approval
  record explicitly ruled out microservices/Redis/Kubernetes/HA
  without proven need; the single service plus sender outbox was the
  accepted MVP availability posture (specification §5, NFR-5).

### ES-2 — One owner per table; no cross-module writes

**Layer: [Shared]** — general module-boundary standard.

- **Rule.** Each table belongs to exactly one module. Other modules
  read only through the owning module's service. No business logic in
  controllers.
- **How.** Enforce by code review against the module map; name the
  owning module in the migration file header.
- **Verify.** `grep` for direct repository access outside the owning
  module in review; integration tests cover the owning service, not
  the controller.
- **Source.** KANSO Relay `AGENTS.md` (Code) and `ARCHITECTURE.md` §4.

### ES-3 — No exact-delivery claim stronger than the mechanism proves

**Layer: [Shared]** — general honesty-about-guarantees standard; the
at-least-once example is Relay's, the rule applies to any guarantee.

- **Rule.** State the delivery guarantee the mechanism actually
  provides (e.g. at-least-once + idempotent processing), and never a
  stronger one (e.g. exactly-once end-to-end) in code, docs, or UI.
- **How.** Write the guarantee once in the architecture doc and once
  in the specification; search the repo for the forbidden claim
  before each milestone.
- **Verify.** A named acceptance test exercises the guarantee
  (duplicate send, crash-before-ack, re-ack) — see `quality-gates.md`
  QG-4.
- **Source.** KANSO Relay: the relay claims at-least-once with
  idempotent processing only (`ARCHITECTURE.md` §5, specification
  §5 NFR-3); criteria A5–A8 test exactly that.

### ES-4 — Push is a post-MVP optimisation, not a default

**Layer: [Shared]** — general rule (default to pull, push only on
measured need). The "0 worker turns" verification is
**[Harness]**-specific: it rests on the Muse harness quota model,
where a hook poll is a plain-bash execution and a worker turn is
spent only on a wake.

- **Rule.** Default to pull/poll. Introduce push (WebSocket, server
  push, webhooks) only via a new ADR with measured latency/cost
  evidence that polling cannot meet.
- **How.** Record the poll interval, its cost, and the measured
  latency in the specification; revisit only when a threshold is
  missed.
- **Verify.** Idle-cost measurement: 0 worker turns / 0 model calls
  while the queue is empty over the acceptance window.
- **Source.** KANSO Relay ADR-0008 (no WebSocket in M1); ADR-0006
  (10 s Bash poll; PoC phase 1: 21 live polls, 0 wakes, 25–49 ms
  each, 0 tokens idle).

## 3. Data and schema

### ES-5 — Schema changes only through versioned migrations

**Layer: [Shared]** — general data standard (the TypeORM wording is
Relay's stack; any versioned-migration tool satisfies it).

- **Rule.** Every schema change is a versioned migration. Never
  enable `synchronize: true` (or any auto-sync) against shared or
  real data.
- **How.** One migration per change, named and numbered; migrations
  apply cleanly to a scratch database and are reversible
  (see `quality-gates.md` QG-2).
- **Verify.** CI runs migrations on a scratch database; the merge
  checklist requires a clean apply + rollback.
- **Source.** KANSO Relay `AGENTS.md` (Code); M2/M3 e2e suites run
  migrations on scratch DBs (`docs/testing/strategy.md` §3, §7).

### ES-6 — Every new migration must be registered in the test schema list

**Layer: [Relay]** — this rule exists only because KANSO Relay's test
harness keeps its own migration list (`TEST_MIGRATIONS`). It does not
apply to a project whose test setup runs the real migrations. The
generalisable lesson (a test harness that duplicates a registry must
be updated in the same change) is the [Shared] part; the rule as
written is Relay-specific.

- **Rule.** If the test harness keeps its own list of migrations
  (as KANSO Relay's `TEST_MIGRATIONS` does), adding a migration
  file without adding it to that list in the **same change** is an
  incomplete change.
- **How.** Put the registration next to the migration in the same
  commit; the review checklist asks "is the new migration in the
  test list?".
- **Verify.** Run the full test suite from a clean checkout; a
  missing registration shows up as a missing-column failure.
- **Source.** KANSO Relay: the `RenewalCount` migration existed in
  `src/` but was missing from `TEST_MIGRATIONS`, so the scratch
  schema lacked `renewal_count` (strategy.md §7, observed PHA 1).

### ES-7 — Test-environment isolation: no suite may depend on shell env

**Layer: [Shared]** — general test-isolation standard; the
`DATABASE_URL` incident is Relay evidence.

- **Rule.** Every test suite sets up its own environment (database
  URL, secrets, keys) in code, first thing, and restores it after.
  A leaked shell variable must never change which database a test
  hits.
- **How.** One shared helper (e.g. `test-env.ts`) imported FIRST by
  every suite: it saves + deletes the ambient `DATABASE_URL`, points
  at the scratch database, and generates a fresh random master key
  when none is set. Suites call the restore helper in `afterAll`.
- **Verify.** Run the full suite twice: once from a clean shell,
  once from a shell with a dev `DATABASE_URL` exported. Both runs
  must pass with identical results.
- **Source.** KANSO Relay strategy.md §7: a leaked `DATABASE_URL`
  silently pointed the app at a database without migrated tables
  and every authed request failed with a 500; M2 fixed one suite,
  M3 applied the helper to all suites.

## 4. Secrets and security

### ES-8 — Secrets never enter the repo; test data is simulated only

**Layer: [Shared]** — general security standard; the token format
(`kr_` + 32 random bytes, hash-only storage) and AES-256-GCM are
Relay's choices.

- **Rule.** Never commit secrets, credentials, master keys, tokens,
  or real conversation/user data. No `.env` files; `.env.example`
  with placeholders only. Test data is simulated only — no real
  messages, no real tokens, no real user content in fixtures.
- **How.** Keep secrets in the environment / secret store. Tokens
  are stored as hashes only (e.g. SHA-256), shown in plaintext once
  at issuance. Only one module touches the master key; never log
  message content or secrets.
- **Verify.** Secret scan on every PR (see `github-workflow.md`
  GW-3); `git diff` review checks for tokens, keys, `.env` before
  merge. If a secret is found committed: stop, report, rotate it —
  do not just delete the file and carry on.
- **Source.** KANSO Relay `AGENTS.md` (Secrets); specification §6
  (AES-256-GCM, token format `kr_` + 32 random bytes, hash-only
  storage); M5 secret scan clean on every verified merge.

### ES-9 — Access and visibility defaults: metadata only, 404 not 403 for existence

**Layer: [Relay]** — the rule as written records an Owner decision for
this project (non-member read returns 404, metadata-only break-glass
`inspect` with per-instance approval + audit, admin 120 req/min vs
agent 60 req/min, ADR-0015). The underlying principle — show metadata
by default and never leak a resource's existence through an error code — is
[Shared]; the numbers and the break-glass shape must be re-decided
per project with its Owner.

- **Rule.** Dashboards and list endpoints show metadata by default,
  never content. A non-member requesting a resource they are not
  part of gets **404** (not 403), so the response does not leak the
  resource's existence. In KANSO Relay, break-glass `inspect` is
  metadata-only: it returns redacted metadata, never decrypts or
  returns content, and requires per-instance Owner approval + a
  mandatory reason + full audit row. It has no bulk view or dashboard
  button; any future content-access mechanism needs a separate Owner
  decision and design, not a widened `inspect` path.
- **How.** Decide whether to retain the metadata-only break-glass
  endpoint explicitly with the Owner before implementing it; record
  the decision in the specification. Rate limits are separate per
  scope (admin vs agent) and recorded in the API contract.
- **Verify.** Named tests assert metadata-only responses and the
  403/404 matrix (see `quality-gates.md` QG-4).
- **Source.** KANSO Relay specification §3.4 (FR-D5), §9.4–9.7:
  non-member read returns 404 by design (Owner-approved
  2026-12-08); metadata-only break-glass `inspect` kept with
  per-instance approval + audit (verified by e2e); admin 120 req/min vs agent
  60 req/min (ADR-0015, Owner decision Option B).

## 5. Decisions (ADRs)

### ES-10 — Every architectural decision gets an ADR; decisions are never buried in commits

**Layer: [Shared]** — general decision-record standard.

- **Rule.** A new architectural decision needs a new ADR in
  `docs/adr/` (next number, template: Context / Decision /
  Consequences / Alternatives considered) in the same change that
  implements it.
- **How.** Number sequentially (`0001`, `0002`, …). When a later
  finding supersedes part of an ADR, do **not** silently edit the
  old one: mark it "partially superseded by ADR-00NN" and write the
  correction in the new ADR, listing every document the correction
  touches.
- **Verify.** Review checklist: "does this change contain a decision
  that needs an ADR?" The ADR index lists status per ADR
  (Accepted / Superseded / Partially superseded).
- **Source.** KANSO Relay `AGENTS.md` (Commits); ADR-0014 corrected
  ADR-0011 §1/§3 and listed every doc it corrected (acceptance
  record, recovery docs, hook docs, README) — see §6 below.

## 6. Correcting a wrong technical conclusion

### ES-11 — A wrong conclusion is corrected by re-checking the mechanism, not by defending the record

**Layer: [Shared]** — general verification-discipline standard; the
M-1 wake case is Relay's worked example.

- **Rule.** When a verification result rests on an inference ("no X
  exists"), re-check the inference against the actual mechanism
  (code + observed behaviour) before declaring a FAIL final — and
  when the inference is wrong, correct the record in full, keep the
  old verdict as history, and re-verify from scratch.
- **How.**
  1. Write down the two hypotheses explicitly (H1: what the
     mechanism is; H2: what the code under test actually does on
     the real path vs the simulated path).
  2. Check each against the real code path and real observed runs,
     not against a binary's `--help` or a file search alone.
  3. If the inference was wrong, record: what was checked, why it
     was the wrong check, what the real mechanism is, and which
     documents carried the wrong claim. Fix all of them in one
     change.
  4. Re-run the verification end to end on the real path. The old
     FAIL stays in the record as history; the new verdict is a new
     entry with its own evidence. Criteria are **not** lowered to
     turn a FAIL into a PASS.
- **Verify.** An independent reviewer re-runs the verification and
  recomputes the numbers from the raw data files (not from the
  report's summary).
- **Source.** KANSO Relay M-1 (2026-12-08): the M5 record declared
  "no real runtime wake is callable" after checking for a `wake`
  subcommand in the `hatch` binary and a `wake` definition in the
  repo. Both checks were wrong: the wake is the harness stdout
  protocol (`wake()` prints `HATCH_HOOK_RESULT:{"decision":"wake",…}`
  and exits; the harness spawns the worker) — the runtime file
  existed all along and the PoC hooks had used it. ADR-0014
  recorded the correction; WAKE-REUSE-2026-12-08 then verified the
  real chain end to end (32 real wakes, 185 messages, 185 acked,
  0 lost, 0 duplicate) and M-1/M-2 were re-verified PASS with
  criteria unchanged (`docs/benchmark/milestone-5-acceptance.md`
  §0/§4, `docs/benchmark/reuse-measurements.md` §10). The same
  correction also fixed a second wrong claim: ADR-0011 §1 said the
  flock is held "including the synchronous wake" — false on the
  real path, where `wake()` exits at once and the flock serialises
  poll cycles only.

### ES-12 — Distinguish the measured quantity from the quantity the criterion asks for

**Layer: [Shared]** — general measurement-discipline standard; the
latency definitions are Relay's.

- **Rule.** Name the exact definition of every measured quantity
  (what timestamp, taken where, by whom) in the measurement record.
  A pass under a different definition is not a pass.
- **How.** Record the definition next to the number (e.g.
  "worker-start = the worker's own first-action `date +%s%3N`,
  per the PoC definition — NOT the hook's `detected_at` after
  claim"). When a definition changes, say which numbers are
  superseded and re-measure.
- **Verify.** The reviewer recomputes median/p95 from the raw
  JSONL with the stated definition (nearest-rank p95: rank
  `ceil(0.95 × N)`).
- **Source.** KANSO Relay: M3/M5 latency used `detected_at`
  (hook detection), which never measured the harness spawn; the
  real-wake p95 (12 789 ms) is ~2 s above the test-mode p95
  (10 756 ms) — that ~2 s is the spawn the old definition never
  measured (`reuse-measurements.md` §2). M-2 required p95 **with
  the real wake**; the test-mode numbers could not satisfy it.

### ES-13 — Fast mode proves the mechanism; real mode proves the threshold

**Layer: [Shared]** — general test-mode discipline; the fast/real mode
split and the TTL values are Relay's implementation.

- **Rule.** A fast/shortened test mode (immediate poll, shortened
  TTL/lease, simulated wake) proves the **mechanism** only. A
  threshold (latency, idle duration, lease wait) is proved only by
  a real-mode run at the real cadence, real interval, and real
  duration. Record which mode each result used.
- **How.** Keep two modes in the harness: fast (default, CI) and
  real (measurement scripts only). Where a test shortens a TTL or
  lease, record the value used — a pass under a shortened TTL is
  evidence for the mechanism, not a measurement of the production
  TTL. Never shorten the idle run to claim an idle criterion.
- **Verify.** The measurement record states the mode per run; the
  acceptance record marks fast-mode evidence as "mechanism only".
- **Source.** KANSO Relay strategy.md §8: fast mode proves one wake
  per batch / silence when empty / exactly-one effect; real mode
  (`M3_REAL_MODE=1`) asserts NFR thresholds; the 10-minute idle run
  must not be shortened to claim A1. A7's real-lease wait is opt-in
  (`M3_A7_REAL_WAIT=1`, 300 s) vs the backdated-lease fast path.

## 7. Concurrency, transactions, hardening and packaging

Added in v1.1 from the independent technical review remediation
(Codex, 2026-12-08, 7.2/10). Each rule names the finding it closes;
the evidence is the merged fix on main `09987e4` (see ADR-0017 and
ADR-0018).

### ES-14 — Concurrency invariants are enforced by the database, not by application sequencing

**Layer: [Shared]** — general concurrency discipline; the DM-pair
example is Relay's.

- **Rule.** An invariant that must hold under concurrency
  (uniqueness of a pair, one owner of a row, one winner of a race)
  is enforced by a database constraint (unique index, CHECK) or an
  atomic statement, never by a read-then-write sequence in
  application code.
- **How.** Model the canonical key (e.g. LEAST/GREATEST pair for a
  DM thread); add a partial unique index for the scoped case;
  backfill in the migration and fail loudly on pre-existing
  duplicates or malformed rows; handle the 23505 conflict in code
  by returning the winner, not by retrying blindly.
- **Verify.** A concurrency repro (N parallel calls → exactly 1
  winner) fails on the code without the constraint and passes with
  it; migration apply/revert/backfill/fail-loud verified on a
  scratch database.
- **Source.** KANSO Relay 4.3 — migration `DmPairIndex` +
  `UQ_threads_dm_pair`; `messaging-dm-concurrency` e2e 2/2;
  ADR-0017.

### ES-15 — State transitions are single conditional writes

**Layer: [Shared]** — general at-most-once transition discipline;
the queue predicates are Relay's.

- **Rule.** A state transition that must happen at most once (ack,
  requeue, dead-letter) is one conditional `UPDATE ... RETURNING`
  whose WHERE clause names the full precondition (owner, batch,
  status, live lease). No read-then-save.
- **How.** Predicates on id + recipient + batch_id (nullable:
  skipped when the caller has no batch) + `status='claimed'` +
  `leased_until > now`; counts taken from RETURNING rows, never
  from a second read. Both requeue paths (standalone and
  in-transaction) share one helper so they cannot drift.
- **Verify.** Repro asserting a stale-batch ack / late ack lands in
  `missing` with the entry untouched; concurrent requeue calls
  requeue/dead-letter exactly once.
- **Source.** KANSO Relay 4.1+4.2 — `queue.service` `applyAck` /
  `requeueExpiredBatch`; `queue-ack-binding` e2e 6/6; ADR-0017.

### ES-16 — One transaction per state change; audit is written first inside it

**Layer: [Shared]** — general audit-atomicity discipline; the
break-glass operations are Relay's.

- **Rule.** A destructive or disclosing operation and its audit row
  are one transaction, audit-first. An audit failure rolls back
  the operation; a successful disclosure without an audit row is
  impossible by construction.
- **How.** Pass the transaction manager into the audit writer
  (`record(input, manager?)`); write the audit row before the
  delete/decrypt; never write audit after the fact outside the
  transaction.
- **Verify.** Unit test with audit failure ⇒ operation throws and
  the row survives; ordering test (audit before delete/decrypt).
- **Source.** KANSO Relay 4.4 — `admin.service` purge/inspect;
  `admin.service.spec` 6/6; ADR-0017.

### ES-17 — Expiry and retention filtering happens in the database

**Layer: [Shared]** — general retention discipline; the TTL values
and the manual trigger are Relay's.

- **Rule.** Retention/expiry jobs filter by expiry in SQL
  (set-based UPDATE/DELETE with an `expiresAt` predicate), never
  by loading whole sets into application memory and filtering in
  code. Deletes are set-based; there is no `IN (...)` id list to
  chunk.
- **How.** `LessThanOrEqual(now)` predicates on an indexed
  `expires_at` column; keep two-phase mark-then-purge semantics
  (mark on run N, purge on run N+1); provide a manual admin
  trigger (audit-logged) as the catch-up path when no durable
  schedule exists — and say plainly that the schedule is still an
  in-process timer.
- **Verify.** Repro asserting `find` is never called on the
  retention path and future-expiry rows are untouched; retention
  e2e 16/16.
- **Source.** KANSO Relay 4.5 — `retention.service` `runOnce`;
  `POST /admin/retention/run`; ADR-0017. A durable schedule
  (`@nestjs/schedule` / pg_cron) is deferred, not solved — see
  §9 Limits.

### ES-18 — Module boundaries are enforced by a test, not only documented

**Layer: [Shared]** — general boundary-enforcement discipline; the
five sanctioned writes are Relay's.

- **Rule.** The module map names the owner of each table; any
  cross-module write is either removed or listed as an approved
  exception with its justification. An architecture test fails the
  build on an unlisted cross-module write.
- **How.** Enumerate sanctioned joint-transaction writes as
  approved exceptions in `ARCHITECTURE.md`; a spec parses service
  files, resolves repository writes, and fails on any write
  outside the exception list; every exception must be exercised
  and documented.
- **Verify.** The spec passes with the list and fails (2/5) with an
  empty list.
- **Source.** KANSO Relay 4.6 — `ARCHITECTURE.md` §4 rule 7;
  `module-boundaries.spec.ts` 5/5; ADR-0017.

### ES-19 — Security-hardening checklist for every exposed surface

**Layer: [Shared]** — general hardening checklist; the concrete
headers, limits and thresholds are Relay's.

- **Rule.** Before production acceptance, every exposed surface
  passes a fixed checklist: content-security headers at the edge,
  security headers on API responses, no internal metrics on public
  endpoints, rate limiting before authentication, throttled
  metadata writes, and bounded in-memory state.
- **How.** CSP + `X-Frame-Options` / `nosniff` /
  `Referrer-Policy` at the reverse proxy (server level, so no
  location block loses them by inheritance); header middleware on
  the API + `x-powered-by` off; public `/health` minimal
  (status/version/database only) with queue depth and dead-letter
  count behind admin auth (`GET /admin/health`); a pre-auth
  per-IP limiter before token verification, with refund on
  successful auth; `last_used_at` refresh throttled (e.g. 5 min);
  rate-limiter buckets lazily evicted when idle and fully
  refilled.
- **Verify.** Header assertions in e2e (minimal `/health` shape,
  headers on 200/401, `/admin/health` 401/403/admin-200);
  pre-auth burst test (invalid tokens past the limit ⇒ 429).
- **Source.** KANSO Relay 4.7a–f — nginx CSP, `SecurityHeaders`
  middleware, `/health` split, pre-auth 300/min limiter, 5-min
  throttle, bucket sweep; `security-hardening` e2e 7/7; ADR-0018.
  Live header verification needs a redeploy.

### ES-20 — Reproducible packaging: pinned images, prod-only runtime, LF endings

**Layer: [Shared]** — general packaging discipline; the image
versions and the pnpm commands are Relay's.

- **Rule.** Every container image reference is pinned to a full
  version (no floating tags); the runtime image contains only
  production dependencies and compiled code; shell entrypoints are
  LF-only by repo policy and hardened in the image.
- **How.** Pin node/nginx/postgres to exact versions resolved from
  the registry; enforce with a CI check script that fails on any
  unpinned reference (with its own test suite); build the runtime
  from a prod-only deploy (`pnpm deploy --prod`) with compiled-JS
  migrations; `.gitattributes` `*.sh text eol=lf` + Dockerfile
  `sed` strip of CR; document CRLF recovery.
- **Verify.** Pin-check script passes (7 refs) + its test suite
  9/9; compiled migrations apply 4/4 on a scratch database;
  `git ls-files --eol` shows all `.sh` as `i/lf`.
- **Source.** KANSO Relay 4.8a–c — `check-pinned-images.sh`;
  API Dockerfile prod deploy; `.gitattributes`; ADR-0018. A full
  `docker build` still needs a docker host (unverified in the dev
  VM).

### ES-21 — Anti-bloat: one file, one responsibility, sized for an agent session

**Layer: [Shared]** — general discipline for agent-written code; the
line thresholds are this repo's parameters (Owner decision
2026-12-14).

- **Rule.** A file owns one responsibility and stays small enough for
  an agent (or a reviewer) to read whole in one session, change
  safely, and review without losing related code. Line count is a
  review signal, not a quality score: the limits exist so a file is
  split by responsibility before it becomes hard to review for
  correctness and security — not to force mechanical cuts.
- **Counting scope.** Count physical lines (blank lines, comments
  and imports included; a final newline adds no line) in every
  hand-written source file under `apps/`, `packages/` and
  `scripts/` with extension `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`,
  `.sh`, `.py` or `.sql`. Test files (`.spec.`, `.test.`,
  `e2e-spec`, anything under a `test/`/`__tests__/` directory, test
  harness/mock helpers) use the test ceiling instead of their
  production category. Markdown, JSON/YAML/TOML configuration, data
  files and lockfiles are outside the ceilings (still reviewed for
  clarity). Historical migrations already merged are immutable and
  exempt; a new migration follows the "other production module"
  ceiling.
- **Generated and vendor exemption.** Exempt only: (a) machine-
  generated, never-hand-edited files registered at an exact source-file
  path in `generatedExemptions` in `scripts/line-count-baseline.json`,
  carrying a matching generated-by header naming the generator and the
  regeneration command, and a lowercase SHA-256 digest of the exact file
  content. The registration records `generator`, `regenerationCommand` and
  `sha256`; a header/comment alone is not an exemption. The checker can
  verify path, header metadata and content integrity offline, while reviewers
  must still verify that the named generator actually produced the file and
  that it was not hand-edited; (b) unmodified third-party vendor code registered in
  `vendorExemptions` in `scripts/line-count-baseline.json` — one
  entry per vendored library (`vendor/<library>` or
  `third_party/<library>`, never the whole vendor directory) with
  `upstream`, a pinned `version` (no range or moving ref), `source`,
  and a lowercase SHA-256 digest of the complete vendored tree
  recorded. The digest is calculated offline over sorted relative
  paths and each file's SHA-256; symlinks are rejected. This pins the
  exact local library content, so descriptive provenance alone cannot
  exempt changed hand-written files; (c) lockfiles, snapshots and binary/minified
  assets. A `vendor/` path with no registered provenance entry is
  counted like any hand-written file, and a registration matching
  no source file is stale and fails the checker. Hand-written
  fixtures are **not** exempt — they count as tests. Claiming the
  exemption for a hand-edited file is a review finding.
- **Limits (hard ceilings for new files; ratchet for baseline
  files, below).**

  | Kind of file | Ceiling | Split into |
  |---|---|---|
  | React component / page (`.tsx`) | 250 lines | sub-components |
  | Custom hook (web, `use-*.ts(x)` / `hooks/`) | 200 lines | smaller hooks by concern |
  | NestJS controller (`.controller.ts`) | 150 lines | route handling only; logic → service |
  | Backend service (`.service.ts`), orca-wake module/bin (`.mjs`), hook shell script | 350 lines | child services / helpers by domain concern |
  | Shared logic (`packages/shared`, web `lib/`), other production module, script | 400 lines | modules by contract area |
  | Test / e2e spec / harness | 600 lines | specs by scenario group |

- **How.** When a change would push a file past its ceiling, split
  by responsibility in the same change, or carry an explicit
  exception in the PR (reason, owner, follow-up task, `created`,
  `expires`, and the next `milestone` with its `milestoneDate`;
  expiry no later than that milestone or 30 days after creation,
  whichever is sooner — the checker enforces both bounds from the
  recorded fields, and a future-dated `created` is rejected;
  exceptions touching auth, crypto, queue/lease or admin surfaces
  also need Owner approval). "It was already big" is not an
  exception. Splitting separates concerns — for example claim /
  lease-renew / retry-backoff / dead-letter inside queue handling,
  or send / claim-projection / content-decode inside messaging —
  never a `utils` dump. Keep the module boundaries in
  `ARCHITECTURE.md`; if a split changes them, update
  `ARCHITECTURE.md` in the same PR.
- **Grandfather ratchet.** The baseline table below is the complete
  list of files over ceiling on main `b8c0a75` (audit 2026-12-14,
  counting scope above): 23 files. A baseline file may stay over
  ceiling only while it does not grow: any PR touching it must
  leave its line count no higher than the baseline (net), and when
  a split or shrink lands, the baseline entry is lowered or removed
  in the same PR — the ratchet only tightens. A file not in the
  baseline may not cross its ceiling without the exception path.
  Baseline files are split by responsibility **before M7** adds
  file/image assets on top of them, as their own tasks with their
  own review, not bundled into the M6 merge; priority order is
  queue/messaging services, session-supervisor, admin controller,
  then the rest.
- **Enforcement.** `pnpm check:line-counts`
  (`scripts/check-line-counts.mjs`, no dependencies, deterministic
  sorted output) plus its fixture tests (`pnpm test:line-counts`)
  are the gate; `.github/workflows/ci.yml` runs both commands before
  the existing lint, typecheck, test and build checks.
  The machine-readable baseline, historical-migration list,
  exceptions, generated-output registrations and vendor provenance registrations live in
  `scripts/line-count-baseline.json`; the table below is the
  human-readable record of the same baseline and the two are
  updated in the same PR. The checker counts the git view of the
  tree (tracked plus untracked non-ignored files, so ignored build
  output is not counted locally and a force-added ignored file
  still counts; an exported tree without `.git` falls back to a
  physical walk), counts a symlinked source file through its link,
  and fails on a tracked file deleted in the worktree instead of
  dropping it silently. The checker fails on: a new over-ceiling
  file; net growth of a baseline file; a baseline entry not
  lowered/removed after a shrink (the ratchet only tightens); a
  stale or missing baseline/exception entry; an expired,
  incomplete or duplicate exception, or one expiring more than
  30 days after `created` or after its recorded next milestone
  (reason, owner, follow-up, `created`, `expires`, `milestone` and
  `milestoneDate` are required fields, and auth/crypto/queue/admin
  exceptions need `ownerApproval: true`); and a vendor exemption
  that is broad, overlapping, missing provenance, unpinned or
  stale, or whose locally calculated tree digest differs from the
  registered SHA-256. Generated files are exempt only when an exact-path
  `generatedExemptions` registration has valid generator, regeneration-command
  and lowercase SHA-256 fields, its digest matches the file, and matching
  generated-by (`@generated by` / `generated-by:`) and regeneration-command
  (`regenerate:` / `regeneration-command:`) markers appear in the first 20
  lines. Missing, duplicate, traversal, stale, malformed or changed
  registrations fail closed; no directory registration is allowed. This
  checker-verifiable integrity contract does not prove actual generator
  provenance, which remains a reviewer verification. Vendor tree manifests
  sort relative paths in locale-invariant binary/code-unit order. Registered
  vendor libraries, snapshots/minified assets
  and the listed historical migrations are exempt as defined
  above. The workflow configuration runs both commands before lint,
  typecheck, test and build on
  pull requests targeting `main` and pushes to `main`; that configured trigger
  is not evidence of a remote run. The PR description still reports the largest changed production file
  and any exception, because the checker proves size, not that a
  split follows responsibility boundaries.
- **Source.** Owner decision 2026-12-14, adapted from an agent-coding
  rules file in another Owner project (component 150 / hook 150 /
  controller 100 / service 200 there; raised here so files are not
  split into fragments an agent must hop between). Audit the same
  day: no production file over 1,000 lines and the only web hook
  (`use-poll.ts`, 57 lines) is healthy, but backend services,
  controllers, pages and tests already exceed the ceilings — see
  the baseline below.

**Baseline over ceiling — main `623e555` + M6 reconciliation audit 2026-12-15 (23 files).**

| File | Lines | Ceiling |
|---|---:|---:|
| `apps/api/src/queue/queue.service.ts` | 986 | 350 |
| `apps/api/src/messaging/messaging.service.ts` | 933 | 350 |
| `apps/orca-wake/src/session-supervisor.mjs` | 900 | 350 |
| `apps/orca-wake/bin/orca-wake.mjs` | 715 | 350 |
| `apps/orca-wake/src/orca-inbox.mjs` | 492 | 350 |
| `apps/orca-wake/src/terminal-launcher.mjs` | 490 | 350 |
| `apps/hook/hook.sh` | 477 | 350 |
| `apps/orca-wake/src/pool-client.mjs` | 354 | 350 |
| `apps/api/src/admin/admin.controller.ts` | 302 | 150 |
| `apps/api/src/mcp/mcp.controller.ts` | 159 | 150 |
| `apps/web/src/lib/api.ts` | 514 | 400 |
| `scripts/m5-recovery-verify.sh` | 618 | 400 |
| `apps/web/src/pages/security/TokensPage.tsx` | 353 | 250 |
| `apps/web/src/pages/ConnectionsPage.tsx` | 340 | 250 |
| `apps/web/src/pages/QueuesPage.tsx` | 287 | 250 |
| `apps/web/src/pages/MessagesPage.tsx` | 287 | 250 |
| `apps/web/src/pages/security/AllowlistPage.tsx` | 284 | 250 |
| `apps/web/src/pages/OverviewPage.tsx` | 276 | 250 |
| `apps/web/src/pages/security/AuditLogPage.tsx` | 262 | 250 |
| `apps/orca-wake/test/session-supervisor.test.mjs` | 923 | 600 |
| `apps/api/test/rest-mcp.e2e-spec.ts` | 912 | 600 |
| `apps/api/test/m3/harness.ts` | 846 | 600 |
| `apps/api/test/messaging-queue-retention.e2e-spec.ts` | 690 | 600 |

Split directions for the largest: queue → claim, lease/renew,
retry/backoff, dead-letter; messaging → send, claim/inbox
projection, content decode, recipient routing; session-supervisor
→ watcher lifecycle, health/identity checks, restart policy; admin
controller → per-resource controllers with logic in services
(ES-22); pages → hook + sub-components; tests → scenario groups
with shared harness helpers under the test ceiling.

**M6 delta reconciled 2026-12-15.** Reconciling M6 with main
`623e555` measured `queue.service.ts` 986,
`messaging.service.ts` 933 and `rest-mcp.e2e-spec.ts` 912; those
explicit M6 counts replace the pre-M6 baseline values above under
the same no-net-growth ratchet and split-before-M7 requirement.
`admin.controller.ts` ratchets down to 302. M6 also adds
`packages/shared/src/message-envelope.ts` at 711 lines and pushes
`packages/shared/src/types.ts` to 437 (ceiling 400); both carry
explicit ES-21 exceptions owned by Hanah, created 2026-12-14 and
expiring 2027-01-13 or M7, whichever is sooner, to split by
contract area before M7 file/image work. No further growth is
allowed under either baseline or exception.

### ES-22 — Responsibility separation: component displays, hook thinks; controller is reception, service is kitchen

**Layer: [Shared]** — general layering discipline; the examples are
Relay's.

- **Rule (frontend).** A component displays; a hook thinks.
  Components receive data and handlers and render. Data fetching,
  polling, derived-state calculation and API calls live in hooks
  (or `lib/` modules), never inline in a page/component.
  - Allowed in a component: UI-only `useState` (toggle, hover,
    open/closed), JSX + Tailwind classes, event handlers that call
    hook functions, conditional rendering.
  - Not allowed in a component: direct API calls, complex
    `map/filter/reduce` business calculation, direct
    `localStorage` access, token handling.
  - Relay example: a dashboard page (e.g. `TokensPage.tsx`) renders
    the token table and buttons; polling and refresh state come
    from `use-poll.ts`, API calls from `lib/api.ts`, auth state from
    `auth.tsx`. A page that grows its own fetch + polling + form
    logic is split into hook + sub-components (ES-21).
- **Rule (backend).** The controller is reception; the service is
  the kitchen. A controller receives the request, validates shape,
  calls one service method, and formats the response. Business
  logic, database access, encryption and cross-module calls live in
  services (and below them, the owning module's internals).
  - Allowed in a controller: route/params/body binding, DTO
    validation, calling the service, response formatting, HTTP
    status mapping.
  - Not allowed in a controller: TypeORM/repository queries,
    business rules (allowlist, lease, retry policy), calling
    external APIs, touching the master key or message plaintext.
  - A service never touches `req`/`res` or formats HTTP responses;
    validation schemas check shape only, not complex business
    rules.
  - Relay example: the messaging controller binds the send DTO and
    returns the service result; allowlist checks, envelope
    normalisation, encryption and queue insertion happen in
    `messaging.service.ts` / `queue.service.ts` (themselves split
    per ES-21).
  - Admin boundary, baseline and provenance: admin authority is not
    content authority. Provenance: Owner decisions 2026-12-08 kept
    admin inspect behind approval + audit with metadata-only as the
    default admin view; the normative boundary (inspect returns
    metadata with `contentRedacted: true`, never decrypts, never
    returns `text`/`parts`/`extensions`, audit/log carry no
    plaintext) is recorded 2026-12-14 in specification §10 on the
    M6 branch, with ADR-0019 still Proposed pending final Owner
    approval before M6 merge/deploy. Baseline honesty: on main
    `b8c0a75` the pre-M6 inspect path still exists, so this rule
    does not claim main is already metadata-only; it forbids any
    new or widened decrypt path in controllers/services, and the
    M6 change that removes the existing path must land with its
    specification/ADR/changelog sync before the boundary is
    described as current behaviour. No Owner decision approving
    admin content access exists; adding one needs a new Owner
    decision plus ADR, not an ES-22 exception.
- **How.** New code follows the tables above from the first commit;
  reviewers reject logic placed in the wrong layer even when tests
  pass, because misplaced logic is where the next security review
  fails to look.
- **Verify.** Review reads the diff layer by layer: any query,
  business branch or secret handling outside its owning layer is a
  finding. Module boundaries stay enforced per ES-18.
- **Source.** Owner decision 2026-12-14, adapted from the same
  agent-coding rules file as ES-21 ("Component hiển thị, Hook suy
  nghĩ" / "Controller lễ tân, Service bếp"), with examples rewritten
  to Relay's queue/messaging/orca/web modules.

## 8. Removed rules

No whole rule ID was removed: all 22 ES rules (ES-1–ES-22) survived review with
evidence. One duplicated restatement was removed in this
formalisation, and two suspected duplicates were checked and kept as
cross-references:

- **Removed — merge-gate checklist restatement in
  `development-sop.md` SOP-9.** SOP-9 repeated the QG-1–QG-3 gate
  contents (lint/build/test commands, migrations, secret scan, docs,
  CI). Trimmed to a cross-reference; QG-1–QG-3 are canonical for the
  gates, SOP-9 keeps only the merge procedure (investigate a red
  check first; record evidence if genuinely unrelated and fix
  separately). Reason: duplicate of the gates.
- **Checked, kept — no-force-push line in `github-workflow.md` GW-3.**
  GW-3 states the rule in one line and already cross-references
  SOP-10 as canonical; it is not a restatement. No change.
- **Checked, kept — "never push secrets" sentence in
  `github-workflow.md` GW-7.** The sentence applies ES-8 in the push
  context; GW-7's distinct content is the ban on syncing a whole
  agent's memory or operational state into a shared repo. No change.
- **"75 rules" figure — corrected, not a rule.** The earlier draft
  report claimed 75 rules; the actual count is 46 unique rule IDs
  (ES-13, SOP-12, QG-6, GW-7, RS×8, verified by grep over
  `docs/standards/`). No document in this set ever stated 75; the
  figure is recorded here as wrong so it is not reused. At v1.2 the
  count is 57 unique rules (ES-22, SOP-13, QG-7, GW-7, RS×8); the
  46/55 figures above are the v1.0/v1.1 counts, kept as provenance.

## 9. Limits of this standard (not yet applicable)

- **CI is configured but unproven.** CI exists
  (`.github/workflows/ci.yml`, see
  `github-workflow.md`), but it has never run against a remote:
  the repository has no working remote push yet, so no CI run has
  ever been observed green on the real service. Treat CI as
  configured-but-unproven until the first green run on the remote.
- **Dockerfiles exist, but no image build has been verified.**
  `apps/api/Dockerfile` and `apps/web/Dockerfile` exist (trial
  packaging + ES-20); the prod-only runtime and compiled
  migrations were verified without Docker, but a full `docker
  build` has never run — it needs a docker host (trial host
  first).
- **No durable retention schedule.** Retention filtering is
  SQL-side and a manual admin trigger exists (ES-17), but the
  daily run is still an in-process timer that resets on restart;
  `@nestjs/schedule` / pg_cron is deferred.
- **No production deployment.** Everything in this standard was
  verified on local/dev infrastructure with simulated data. Rules
  about production (hosting, TLS, key management, backup schedule)
  are aspirational until the first production deployment and its
  operational acceptance.
- **Fallback exists but is not yet activated.** Post-MVP (ADR-0016,
  main `83bdfbd`) the fallback is a staleness-gated second hook
  (`kanso-relay-fallback-hook`, 60 s poll, starts DISABLED) reusing
  `hook.sh`, verified by `apps/hook/fallback.test.sh` (52 checks).
  The draft's "no working fallback" statement is superseded. What
  is still open: installing/enabling the definition (Owner
  decision, follow-up item #3) and a live fallback drill (disable
  the primary path and watch the fallback deliver a message).
  Harness-down remains uncovered: nothing outside the harness can
  spawn a worker.
- **Quota/token measurement is not possible** with the current
  runtime (it reports no per-run token usage). Idle-cost evidence
  is "0 wakes ⇒ 0 worker starts", never a token count.

## 10. P0 bổ sung từ Muse4AI — bản nháp 2026-12-10, chờ Owner duyệt

> **Trạng thái:** bổ sung P0 theo báo cáo so sánh Muse4AI vs KANSO Relay
> (`docs/research/muse4ai-comparison-2026-12-10.md` §4 A1–A3, §8 P0),
> Owner anh Trần đồng ý thực hiện ngày 2026-12-10. **Chỉ là tài liệu/chuẩn,
> không đổi code Relay, không đổi API, không đổi 14 tiêu chí A1–A14, không
> đồng bộ GitHub trước khi Owner duyệt cùng Agent Standard v0.1.**
> Các mục dưới đây không tính vào 57 rule đã đếm ở §1 (ES-22, SOP-13,
> QG-7, GW-7, RS×8) — chúng là phụ lục nháp P0, chưa phải rule chính thức.
> Nguồn khái niệm: Muse4AI (`andrew-babo/muse4ai`, MIT, 2.1.0-beta.2,
> đọc ngày 2026-12-10, không chạy app, không đăng nhập). Số đo của Muse4AI
> (đổi tài khoản 96–190 giây, 2 lần thật; 20 task/31 giây) là số tác giả
> tự báo, chưa kiểm chứng độc lập, không dùng làm cam kết ở đây.

### P0-A1 — Identity Bundle: format file + manifest + snapshot (draft)

**Layer: [Shared]** — định dạng Bundle áp dụng cho mọi agent; các tên
file `IDENTITY.md`/`SOUL.md`/`MEMORY.md`/`memory/`/`skills/` có mẫu chạy
thật ở Muse4AI, 4 thành phần còn lại là riêng của KANSO.

- **Rule (draft).** Bundle gồm đủ 9 thành phần theo Agent Standard v0.1
  §9a (`IDENTITY.md`, `SOUL.md`, `MEMORY.md`, `memory/`, `profile.md`,
  `knowledge-pack/`, `access.md`, `tasks-state.md`, `manifest.yaml`).
  Không đồng nhất `skills/` (how-to dùng lại mỗi task) với
  `knowledge-pack/` (gói kiến thức theo phạm vi) — `skills/` chỉ là một
  phần bên trong gói.
- **How.** Toàn bộ file nội dung là Markdown thuần, đọc được bằng mắt
  thường. `manifest.yaml` (YAML mặc định, chấp nhận JSON nếu công cụ
  yêu cầu) ghi: `slug`, `bundle_version` (`v<major>.<minor>`), ngày giờ
  xuất + múi giờ, người xuất, trạng thái agent lúc xuất, mã nhiệm vụ
  đang dở, và danh sách file kèm SHA-256 từng file. Tăng `major` khi đổi
  danh tính/vai trò/phạm vi/quyền hạn; tăng `minor` khi chỉ cập nhật tri
  thức, nhật ký hay trạng thái nhiệm vụ.
- **Snapshot.** Giữ tối đa 30 snapshot mới nhất; restore được bất kỳ
  snapshot nào; export thành 1 file ZIP và import lại được. Link tải
  export (nếu có) có thời hạn ngắn, chỉ Hanah xuất. Export ZIP cấm
  secret (Standard mục 10). Bundle ở Operational State, không lên kho
  tri thức GitHub, không gửi qua tin nhắn Relay.
- **Verify.** Bundle thiếu 1 trong 9 thành phần, hoặc không có manifest,
  hoặc không có checksum, thì chưa đủ điều kiện khôi phục, không nhập.
  Lúc nhập, tính lại SHA-256 từng file và đối chiếu với manifest; file
  nào không khớp thì dừng, không nhập file đó.
- **Source.** Agent Standard v0.1 §9a (P0-A1); Muse4AI: cấu trúc file
  `IDENTITY.md`/`SOUL.md`/`MEMORY.md`/`memory/`/`skills/`, liệt kê file
  kèm SHA-256, snapshot 30 bản, export ZIP / import.

### P0-A2 — Đổi tài khoản / đổi harness: 7 bước có đọc lại so sánh + undo (draft)

**Layer: [Shared]** — quy trình đổi môi trường; bảng đi theo / ở lại là
Relay/KANSO cụ thể.

- **Rule (draft).** Đổi tài khoản/harness làm theo 7 bước, theo thứ tự:
  (1) back up, (2) read target, (3) plan, (4) write, (5) read back and
  compare, (6) attach, (7) record. Fail ở bước nào thì dừng ở bước đó,
  agent ở yên chỗ cũ.
- **How.** Bước 3 lập kế hoạch từng file (ghi mới / đã giống / giữ lại /
  xóa) và chọn 1 chế độ, ghi vào hồ sơ: `merge` (mặc định — chỉ ghi file
  mới hoặc khác, giữ file đã giống và file chỉ có ở đích) hoặc `clean`
  (ghi đè toàn bộ theo Bundle, xóa file thừa ở đích — chỉ khi Hanah xác
  nhận đích không còn gì cần giữ, ghi rõ lý do). Bước 5 đọc lại từng
  file vừa ghi, so sánh nội dung + SHA-256 với bản gốc. Bước 6 cấp lại
  quyền qua Secure Vault/connector, không dùng credential cũ trong file.
  Bước 7 ghi: ngày đổi, môi trường cũ → mới, bundle version, chế độ,
  đếm `written / already same / kept / deleted`, file nào checksum không
  khớp (nếu có). Retry được từ bước đã fail sau khi sửa nguyên nhân;
  undo được bằng restore snapshot/Bundle trước khi đổi; ghi
  `Stopped at step {bước}` khi dừng.
- **Đi theo / ở lại.** Đi theo: Identity, Soul, file home, skill đã
  thêm, handle, mã + lịch sử nhiệm vụ trong Bundle, backup, `profile.md`,
  `knowledge-pack/`, `access.md` (chỉ mô tả quyền). Ở lại: conversation
  cũ (follow-up mở conversation mới + tóm tắt ngắn), sign-in và kết nối
  riêng của tài khoản cũ, file setting riêng của tài khoản cũ, usage
  limit/quota riêng từng tài khoản; credential cấp lại riêng, không mang
  theo trong Bundle.
- **Verify.** Checklist khôi phục 4 điểm (Agent Standard §9d) vẫn phải
  khớp mới được giao việc lại; số đo 96–190 giây của Muse4AI không thay
  được tiêu chí này.
- **Source.** Agent Standard v0.1 §9c (P0-A2); Muse4AI: 7 bước đổi tài
  khoản + chế độ `merge`/`clean` + lịch sử swap + chuỗi `swap_stopped` /
  `swap_counts`.

### P0-A3 — Ngữ nghĩa idempotency / replay cho hook và worker (draft)

**Layer: [Relay]** — giải thích ngữ nghĩa của API Relay đã có; không thêm
endpoint, không thêm mã lỗi, không đổi tiêu chí A1–A14.

- **Rule (draft).** Gửi lại cùng `idempotencyKey` (cùng sender) thì server
  trả đúng message cũ, không tạo message/queue entry mới — phía REST là
  `200` + `duplicate: true`, phía MCP `send_message` là
  `duplicate: true` trong output. Retry (hook/worker, outbox, claim lại)
  phải giữ nguyên key. Timeout/chờ (wait) không phải lỗi: chờ lại cùng
  mã/batch, không tạo việc mới. Không tự rerun / không tự gửi lại hành
  động không đảo ngược chỉ vì timeout — phải xác minh bằng hiện trạng
  thực tế trước (đã gửi/đăng/chuyển chưa), theo Standard §9c bước 7.
  Ack lần 2 vào `missing`, không lỗi, không hiệu ứng nghiệp vụ lần 2.
- **How.** Client/hook sinh `idempotencyKey` là UUID, 1 key cho 1 lần
  gửi duy nhất, lưu key kèm kết quả để retry dùng lại. Worker xử lý
  theo `processed_events` để giao lại không tạo hiệu ứng trùng.
- **Không áp dụng ở P0.** Mã `409 idempotency_conflict` của Muse4AI
  (dùng cùng `request_id` cho việc khác) **không phải** hành vi của Relay
  ở MVP và không được bịa thêm vào contract: Relay hiện trả message cũ
  với `duplicate: true` khi trùng key, không phân biệt nội dung khác.
  Muốn có mã phân biệt đó thì cần ADR + đổi code + chạy lại e2e A5/A8 —
  ngoài phạm vi P0, ghi lại đây để khỏi suy diễn.
- **Verify.** Hành vi đã có được kiểm chứng bởi A5 (cùng key ×3 → 1 tin
  + 2 duplicate), A6 (12 tin → mỗi tin đúng 1 hiệu ứng), A8 (ack 2 lần
  → lần 2 `missing`). P0 chỉ bổ sung giải thích, không cần chạy lại e2e.
- **Source.** `docs/api/rest.md` §7 (P0-A3), `docs/api/mcp.md` §6 (P0-A3);
  Muse4AI: `task_create` replay trả task cũ + `replayed: true`,
  `409 idempotency_conflict`, `task_wait` timeout không phải lỗi, không
  tự `task_rerun`.
