# GitHub Workflow (draft)

Status: **DRAFT** — extracted from KANSO Relay (M1–M5 +
WAKE-REUSE-2026-12-08, main `fbe5b44`, 2026-12-08). Covers branches,
CI, remote setup, and the push/sync rules that were actually used
and the ones that blocked work. Where KANSO Relay's remote was not
yet usable, this document says so plainly instead of describing an
idealised flow.

## 1. Scope

Applies to the project's GitHub repository: branch model, CI, remote
setup and permissions, push/sync rules, and what to do when the
remote is not ready. It does not cover the shared knowledge base
sync (Single Writer rule — the Chief Agent owns that, outside this
repo) or production deployment.

## 2. Repository and remote

### GW-1 — One private repo per project; remote created by the Owner, never by an agent

**Layer: [Shared]** — general repo-ownership rule (one private repo per
project, created by the human owner, never by an agent); the kansoplant
account and the typo check are Relay instances, and the
no-browser-login / no-credentials detail is the harness method.

- **How.** The Owner creates the (private, empty) repository under
  the agreed account. Agents never create a repository, never use
  `gh` CLI, never log in via browser, and never ask for a password,
  OTP, or 2FA. Verify remote visibility by API only.
- **Verify.** The repo is visible to the project's GitHub Connector
  and the local remote URL matches the agreed name exactly — check
  for typos before any push (a typo'd repo is cheap to create and
  confusing to keep).
- **Source.** KANSO Relay `AGENTS.md` (Repository) and `REMOTE.md`:
  remote `kansoplant/kanso-relay` (Private), created 2026-12-07 by
  anh Trần; a typo'd `kansoplant/kanso-replay` was also created the
  same day and is empty/unused. The approval record's first
  assumption (`heijiboy/kanso-relay`) was superseded.

### GW-2 — Write access is granted by installing the GitHub App for the account, selecting only that repo

**Layer: [Harness]** — the write-access mechanism is the Muse GitHub App
(the harness's GitHub Connector); the 403 symptom and the
kansoplant/kanso-relay instance are Relay's.

- **How.** The Owner installs the Muse GitHub App on the account
  that owns the repo and selects **only** the project repo. Until
  that is done, first push fails with 403 on git-tree creation —
  that is the expected symptom, not a bug to work around. Do not
  try alternate credentials, personal tokens, or a different
  account.
- **Verify.** A push succeeds; before that, `git ls-remote` / the
  Connector's repo listing shows the repo as visible.
- **Source.** KANSO Relay: push of M1 failed 2026-12-07 21:44 with
  403 — Muse GitHub App not yet installed for `kansoplant` / repo
  not selected. As of main `fbe5b44` (2026-12-08) the first push is
  still blocked on this step (Owner follow-up item #1 after MVP
  acceptance).

## 3. Branches and CI

### GW-3 — Branch model: `main` + short-lived feature branches; CI on push/PR to `main`

**Layer: [Shared]** — general branch-model and CI discipline; the
toolchain pins (pnpm 9.15.4, Node 22, postgres:16.16) are Relay's.

- **How.**
  - `main` is the only long-lived branch. Feature branches are
    short-lived, named `<milestone>/<slug>` (SOP-1), merged by
    merge commit (no squash-only rule is prescribed here; keep the
    merge commit so the branch history stays readable — KANSO
    Relay's log reads as `Merge m5/… into main`).
  - No force push, no history deletion on `main` (SOP-10).
  - CI workflow (`.github/workflows/ci.yml`) triggers on
    `pull_request` and `push` to `main`, runs on `ubuntu-latest`
    with a PostgreSQL 16 service, and runs, in order: install
    (`pnpm install --frozen-lockfile`), lint, typecheck, unit
    tests (API + web), e2e (`/health` — no DB needed in the
    smoke job; full e2e runs on `main` and on demand), build
    (shared + API + web). Any failing step fails the workflow.
  - CI also runs a secret scan (`gitleaks`-style or equivalent)
    and `pnpm audit` on every PR; a high-severity vulnerability
    blocks merge until triaged (QG-3).
- **Verify.** The CI run for the branch is green before merge
  (SOP-9). The workflow file pins the toolchain versions used
  (KANSO Relay: pnpm 9.15.4, Node 22, postgres:16.16).
- **Source.** KANSO Relay `.github/workflows/ci.yml`;
  strategy.md §5.

### GW-4 — Lockfile discipline: `--frozen-lockfile` in CI; fix drift in the same change

**Layer: [Shared]** — general lockfile discipline (frozen install in CI,
fix drift in the same change); the `fa35a36` incident is Relay's.

- **How.** CI installs with `--frozen-lockfile`. If a dependency
  was added to `package.json` without updating the lockfile, CI
  fails — fix the drift in the same change (add the missing direct
  dependency, regenerate the lockfile), do not loosen the install
  command.
- **Verify.** `pnpm install --frozen-lockfile` passes locally
  before pushing; the bootstrap/dev-env script exits 0 after the
  fix.
- **Source.** KANSO Relay commit `fa35a36 m4(bootstrap): fix
  lockfile drift and bootstrap EPERM handling` — the lockfile was
  missing the direct `express` dependency; fixed in the same
  change that broadened EPERM tolerance.

## 4. Push and sync rules

### GW-5 — Push only from `main`, only after the merged verification re-run

**Layer: [Shared]** — general push discipline (push only a verified
`main`, fast-forward); the M5/WAKE-REUSE verification practice is the
Relay evidence for it.

- **How.** Merge to `main` first (SOP-8/9), re-run the full
  verification on the merged `main` (lint, build, unit, e2e,
  secret scan), and only then push. Never push a branch that has
  not passed the gates, and never push from a worktree branch
  directly to the remote's `main`.
- **Verify.** The push is a fast-forward from a verified `main`
  commit; the commit hash pushed is the one the coordinator
  verified.
- **Source.** KANSO Relay M5/WAKE-REUSE practice: the coordinator
  verified main `302eff1` (tree clean, 335 files) before reporting;
  Hanah re-verified independently.

### GW-6 — The local repo is the source of truth until the first push succeeds; a repo is a versioned copy, not the master

**Layer: [Relay]** — the rule as written records the Stage 5 governance
decision (internal harness files are the source of truth; a repo is a
versioned copy only). The generalisable lesson (verify
restore-from-remote before treating the remote as the backup) is
[Shared].

- **How.** Until the remote is writable, the local checkout (and
  its worktrees) is the only copy — keep it backed up (see
  `recovery-sop.md` RS-3). Once pushing works, the rule flips:
  push after every merged milestone, and verify restore-from-
  remote (clone to a scratch directory, build, run tests) before
  treating the remote as the backup.
- **Verify.** After the first push: `git clone <remote>` to a
  scratch path, `pnpm install --frozen-lockfile`, `pnpm build`,
  `pnpm test` — all pass.
- **Source.** KANSO Relay knowledge governance (Stage 5): "The
  internal harness files remain the single source of truth; a repo
  would be a versioned copy only." Owner follow-up item #1 after
  MVP acceptance: "Hoàn tất push GitHub và xác minh khả năng khôi
  phục mã nguồn từ remote".

### GW-7 — What is NOT pushed / NOT synced

**Layer: [Shared]** — general push/sync hygiene (never push secrets,
never sync operational state); the Stage 5 allowlist and the
agent-memory scope are Relay instances.

- **How.** Never push: secrets, `.env` files, real conversation
  data, real tokens, the master key. Never sync a whole agent's
  memory or operational state (task ledgers, queues, polling
  state, checkpoints) into a shared repo — operational state lives
  separately and is not synced.
- **Verify.** `.gitignore` + allowlist + secret check before
  commit (QG-3); the sync scope is written down (allowlist) before
  the first push.
- **Source.** KANSO Relay Stage 5 governance: allowlist +
  `.gitignore` + secret check before commit; operational state in
  `~/workspace/operations/agent-state/` is NOT synced to GitHub;
  "Do not sync a child agent's entire memory into the shared
  knowledge base."

## 5. Limits of this workflow (not yet applicable)

- **No push has ever succeeded for this project.** As of main
  `fbe5b44`, the remote exists but write access is still pending
  (GW-2). Every rule in §4 about pushing is therefore
  **prescribed but unproven** for KANSO Relay — it is the workflow
  to follow once access is granted, not a record of runs that
  happened. The first push + restore-from-remote verification is
  Owner follow-up item #1.
- **CI has never run on the remote.** `.github/workflows/ci.yml`
  exists and is correct as written, but no CI run has been
  observed green on GitHub. Until the first green run, "CI green"
  (SOP-9) is satisfied locally only.
- **No Dockerfile / no container build in CI.** The repo has
  `docker-compose.yml` for the dev database only; there is no
  application image build in CI and no container registry step.
- **No release/tag process.** Versioning is `vMAJOR.MINOR.PATCH`
  with milestone pre-releases (`-M1`, `-M2`, …) in CHANGELOG.md,
  but no git tags or GitHub Releases have been created. Define
  the tagging rule before the first release.
