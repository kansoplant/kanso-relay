# Quality Gates (draft)

Status: **DRAFT** — the gates KANSO Relay actually enforced from M1
to M5 and WAKE-REUSE-2026-12-08 (main `fbe5b44`, 2026-12-08),
generalised for reuse. QG-7 is **formalised 2026-12-08** (first run:
the Codex independent technical review, remediation merged to main
`09987e4`); QG-1–QG-6 remain DRAFT. A gate is a **pass/fail check with a named
command and a recorded result**. A gate that cannot be run is marked
NOT VERIFIED, never passed by assumption. Thresholds are project
parameters — the mechanism (named test, recorded evidence, no
lowering of criteria) is the reusable part.

## 1. Scope

Applies to every merge to `main` and to every milestone/milestone-
acceptance decision. Gates QG-1–QG-3 run on every change; QG-4 runs
when the change touches the covered behaviour; QG-5 runs at each
milestone; QG-6 runs at acceptance; QG-7 runs before production
acceptance. "No criterion may be lowered to
declare completion" (specification §8) applies to all of them.

## 2. The gates

### QG-1 — Lint, typecheck, build, unit tests pass (every change)

**Layer: [Shared]** — general gate discipline (named commands, exit 0,
recorded counts); the pnpm/Jest/Vitest commands are Relay's stack.

| Item | Command (KANSO Relay) | Pass condition |
|---|---|---|
| Lint | `pnpm lint` | Exit 0, all workspaces |
| Typecheck | `pnpm typecheck` | Exit 0 |
| Unit tests | `pnpm test` (Jest API, Vitest web) | Exit 0; new behaviour has unit tests |
| Build | `pnpm build` | Exit 0, all workspaces |

- **How.** Run in this order; any failure blocks merge. Record the
  exact counts in the merge/acceptance note (e.g. "unit API 140/140,
  web 68/68").
- **Verify.** The reviewer re-runs the commands on the merged
  `main`, not only on the branch.
- **Source.** KANSO Relay `AGENTS.md` (Before merge, items 1–2);
  `.github/workflows/ci.yml` (lint · typecheck · test · build);
  acceptance record §3/§4 (merged-run counts).

### QG-2 — Integration and e2e pass on real PostgreSQL (every change with behaviour)

**Layer: [Shared]** — general real-database integration/e2e discipline
(never a mock, never a shared/production database); the 80% floor,
module list, and queue-transition list are per-project parameters.

| Item | Command (KANSO Relay) | Pass condition |
|---|---|---|
| Integration | `pnpm test:int` (real PostgreSQL) | Exit 0 |
| End-to-end | `pnpm test:e2e` (`--runInBand`, shared scratch DB) | Exit 0, all suites |

- **How.** Integration/e2e run against a real database, never a
  mock, never a shared/production database, never with real tokens
  or real messages (simulated data only). Migrations apply cleanly
  to a scratch database and are reversible. Each e2e suite drops
  and re-creates the scratch DB in `beforeAll`; suites never run in
  parallel.
- **Coverage floor.** API unit + integration ≥ 80% lines on the
  core modules (`queue`, `messaging`, `auth`, `crypto`,
  `retention`); 100% of queue state transitions exercised
  (pending → claimed → acked / → pending on lease expiry / → dead).
  Coverage is a floor, not a goal: a criterion is passed by its
  named test with recorded evidence, not by a percentage.
- **Verify.** Record suite counts (e.g. "e2e 14 suites, 100/100").
  Run once from a clean shell and once with a dev `DATABASE_URL`
  exported — identical results (ES-7).
- **Source.** KANSO Relay strategy.md §2–§3, §7; M5 merged run:
  e2e 14 suites 99/99, hook 37/37, renew 8/8, outbox 32/32; after
  the M5 follow-up merge (main `302eff1`, verified by Hanah):
  e2e 14 suites 100/100, hook 51/51, renew 8/8, outbox 32/32.

### QG-3 — No secret in the diff; dependency audit clean (every change)

**Layer: [Shared]** — general secret-scan and dependency-audit gate
discipline.

| Item | How | Pass condition |
|---|---|---|
| Secret scan | `gitleaks`-style scan (or equivalent) on every PR + manual `git diff` review for tokens, keys, `.env` | Zero findings |
| Dependency audit | `pnpm audit` (or OSV audit, `scripts/osv-audit.mjs`) on every PR | No un-triaged high-severity vulnerability; a high blocks merge until triaged |

- **How.** Scan runs in CI; the reviewer also reads the diff.
  If a secret is found committed: stop, report, rotate — do not
  just delete the file.
- **Verify.** CI job result + the reviewer's diff check are both
  recorded.
- **Source.** KANSO Relay strategy.md §5; `AGENTS.md` (Before merge,
  item 4; Secrets); M5 acceptance record §3 ("secret scan clean").

### QG-4 — Acceptance criteria map to named tests with recorded evidence (per milestone)

**Layer: [Shared]** — general criterion→test mapping and measurement
discipline; the criterion-pattern table is Relay's A-criteria.

- **Rule.** Every acceptance criterion maps to at least one named
  test, and passing a criterion requires that test's recorded run
  — not prose. Define the criteria with thresholds **before**
  building (specification §8 style table: criterion, threshold,
  milestone that proves it).
- **How.** Keep a criterion → test table (strategy.md §4 style):

  | Criterion pattern | Named test pattern |
  |---|---|
  | Idle cost (0 wakes in N min, empty inbox) | Idle e2e, real mode, full duration — never shortened |
  | Latency median/p95 | Latency e2e, real mode, N ≥ 20, recomputed from raw JSONL |
  | Burst → 1 wake | Burst e2e at 1× and larger scale (e.g. 20, 50) |
  | Duplicate key → 1 stored, N× `duplicate` | Integration + e2e |
  | Exactly-once effect / crash-before-ack / re-ack | Exactly-once e2e incl. real-lease wait option |
  | Auth matrix (wrong/revoked/other-agent → 403; non-member → 404; no content leaked) | Integration + e2e, metadata-only assertions |
  | Kill/restart, pending intact | Recovery e2e (real spawned process, SIGKILL) |
  | Retention purge per TTL | Integration, verified directly in DB |
  | Group delivery, non-member blocked | Integration + e2e |
  | Relay down → spool → drain exactly once | Outbox e2e (real outbox script, real restart) |
  | Dashboard, no content leaked | UI tests + code inspection + real-browser check (see QG-5) |

- **Measurement rules.**
  - Raw results go to committed files (JSONL + summary JSON); the
    human-readable record cites them. Every number recomputable
    from raw data.
  - Median: middle value (average of the two middles for even N).
    p95: nearest-rank, rank `ceil(0.95 × N)`.
  - State verified in the database (`queue_entries`,
    `processed_events`), not only from logs.
  - Fast mode proves the mechanism; real mode proves the threshold
    (ES-13). Record the mode per run.
  - Where a test shortens a TTL/lease, record the value used.
- **Verify.** The acceptance record has one row per criterion with
  Evidence + Status. Status values: `PASS (verified)` (recorded
  run named), `PASS (prior evidence)` (measured earlier,
  re-verification pending — not a pass for the current milestone),
  `PENDING` (not a pass), `NOT VERIFIED` (with how to check).
- **Source.** KANSO Relay specification §8 (A1–A14);
  strategy.md §4; acceptance record §1 (all 14 A-criteria with
  named evidence); reuse-measurements §0 (definitions, DB
  verification, raw files).

### QG-5 — Real-environment checks are not replaced by unit/render tests (per milestone, when applicable)

**Layer: [Shared]** — general real-environment discipline; the listed
cases (real browser, real runtime wake, VM replacement) are Relay's.

- **Rule.** A check the Owner explicitly scoped to a real
  environment (real browser, real host, real runtime wake) is NOT
  VERIFIED until it runs in that environment. Unit tests, render
  tests, and simulated-mode runs are supporting evidence only.
- **How.** When the environment is unavailable, write the concrete
  plan into the acceptance record (where, with what tool, what
  data at what scale, what sizes/cases, where to record the
  result) and leave the status NOT VERIFIED.
- **Real KANSO Relay cases:**
  - Real-browser responsive check (Owner, 2026-12-08 09:55):
    desktop 1440×900, laptop 1280×800, tablet 820×1180, mobile
    390×844 and 360×740, with realistic-scale simulated data
    (8–12 agents, 15–25 threads, 100+ messages, 20–50 pending,
    3–5 dead-letter, 20+ audit rows). First attempted in M5
    follow-up with Playwright (`scripts/responsive-check.mjs`,
    30/30 PASS) — the plan in the acceptance record §2 is the
    template for recording such a check.
  - Real runtime wake (M-1): test-mode wake numbers could not
    satisfy the criterion; only the real-harness run counted
    (ES-12).
  - VM-replacement recovery (M-3): simulation PASS only; the real
    new-host run is still open (see `recovery-sop.md` RS-4).
- **Verify.** The acceptance record's §2-style section exists for
  every NOT VERIFIED item, with the concrete plan.
- **Source.** KANSO Relay acceptance record §2; strategy.md §9
  (recovery after VM replacement — M5 formal test).

### QG-6 — Milestone acceptance: mandatory items gate the verdict; nothing is lowered

**Layer: [Shared]** — general milestone-acceptance discipline; the
Owner-decision recording is Relay's process, the mechanism applies to
any project.

- **Rule.** The acceptance record is the single record for the
  milestone. Cross-cutting mandatory items (things the criteria
  table alone does not capture) are listed in a §0-style block and
  gate the verdict: do not declare completion while any mandatory
  item is not PASS.
- **How.**
  - Verdict options: accepted / accepted conditionally (with the
    open items named) / NOT accepted. A conditional acceptance
    names exactly what is still open and who decides next.
  - Old FAILs stay in the record as history when re-verified; the
    new verdict is a new dated entry with its own evidence
    (ES-11). Criteria are never lowered to turn a FAIL into a
    PASS — that decision belongs to the Owner, recorded with date
    and reasoning.
  - The Owner's decision (accept / conditional / not yet) is
    recorded verbatim-ish with date, time, and the follow-up items
    in priority order.
- **Verify.** The record has no `PENDING` cell at sign-off; every
  row has evidence or an explicit NOT VERIFIED + plan.
- **Source.** KANSO Relay acceptance record §0 (M-1/M-2/M-3
  mandatory block), §3 ("No `PENDING` cell remains"), §4 (M-1/M-2
  re-verified PASS, criteria unchanged), §5 (Owner decision
  2026-12-08 13:09 — MVP Functional Acceptance, conditional, with
  6 follow-up items in priority order).

### QG-7 — Independent Technical Review (before production acceptance)

**Layer: [Shared]** — general independent-review discipline; the
Codex review is Relay's first run. **Status: formalised
2026-12-08** (QG-1–QG-6 remain DRAFT).

- **Rule.** Before production acceptance, an independent party
  that did not write the code reviews it against the source.
  Every finding is independently verified (repro test failing
  before the fix, passing after), severity-classified, and either
  fixed with evidence + fix + regression test or explicitly
  deferred by an Owner decision. No mechanical fixes from the
  report; no finding is closed on a report alone.
- **How.**
  - The reviewer verifies each finding against the source code
    and classifies severity (High / Medium / Low). A finding
    that does not reproduce is recorded as NOT CONFIRMED with
    its evidence — it is not silently dropped and not fixed
    blindly.
  - Each confirmed finding gets: a repro test, the fix, and a
    regression test. The fix lands on its own branch; the
    coordinator re-verifies each merge on `main` (QG-1–QG-3
    plus the touched e2e) and records the merge log: branch,
    merge commit, and re-verification counts.
  - MVP scope stays frozen during remediation: correctness and
    hardening only, no new features.
- **Verify.** The review record lists verdict + severity + branch
  + merge commit per finding; the final `main` run is green
  (lint, build, unit API/web, touched e2e); deferred items name
  the Owner decision that deferred them.
- **Source.** KANSO Relay: Codex independent technical review
  2026-12-08 (overall 7.2/10; findings 4.1–4.9, all confirmed,
  4.9 partially), remediation merged 2026-12-08 on main
  `09987e4` (7 branches, 1 merge-interaction fix, final unit API
  176/176 + web 68/68); ADR-0017/0018; recorded in
  `docs/operations/operational-acceptance.md` §13.

## 3. What the gates do not cover

- **Performance beyond the acceptance thresholds.** Load/performance
  testing beyond the criteria is a separate work item (M5 in KANSO
  Relay), not part of the merge gates.
- **Production readiness.** These gates verify the code on local/dev
  infrastructure. Operational acceptance before production (go-live
  checklist, rollback plan, backup/restore verified) is a separate
  gate owned by the deployment plan — see `recovery-sop.md`.
- **Real-agent behaviour.** Live-agent cutover (one agent at a time,
  Owner approval) is outside these gates; all tests use simulated
  data.
