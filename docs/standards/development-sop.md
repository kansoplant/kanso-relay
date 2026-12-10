# Development SOP

Status: **v1.1 — 2026-12-08** (v1.0 formalised 2026-12-08, reviewed
against how KANSO Relay was actually built: M1–M5 +
WAKE-REUSE-2026-12-08 + post-MVP, main `83bdfbd`; v1.1 adds SOP-13
commit attribution from the independent technical review
remediation, Codex 2026-12-08, merged to main `09987e4`). Formerly
DRAFT (main `fbe5b44`). This SOP
describes the working method that produced the result; it is a
starting template for future projects, to be adapted per project.
Companion docs: `engineering-standard.md` (what good looks like),
`quality-gates.md` (what must pass), `github-workflow.md` (repo
automation), `recovery-sop.md` (when things break). Each rule carries
a layer label — **[Shared]**, **[Relay]**, or **[Harness]** — with the
same meaning as in `engineering-standard.md` §1; the evidence snapshot
(113 commits / 28 merges / 335 files / 15 ADR at `fbe5b44`; 130 commits
/ 35 merges / 349 files / 16 ADR at `83bdfbd`; 46 unique rules in total)
is recorded there.

## 1. Scope

Applies to all development work on a project: feature work, fixes,
docs, benchmarks, and verification tasks. It covers worktrees and
branches, commits, changelog, review, and merge. It does not cover
production deployment (Owner approval required separately) or the
shared knowledge base (Single Writer rule — outside the repo).

## 2. Work organisation

### SOP-1 — One work unit = one branch = one worktree; never work directly on `main`

**Layer: [Harness]** — the rule is the Muse harness working method:
several workers in parallel, each in its own worktree, coordinated by
a Chief Agent. Git worktrees themselves are general git practice, but
the "one worktree per active branch, main checkout stays clean"
discipline exists to keep parallel harness workers from interfering.

- **How.** Create a short-lived branch per work unit, named
  `<milestone>/<slug>` (e.g. `m5/responsive`, `reuse/verify`,
  `m5f/ratelimit`), from current `main`. Create a dedicated worktree
  for it — do not touch the main checkout:
  ```bash
  git worktree add ~/workspace/projects/worktrees/<name> -b <branch> <base-commit>
  ```
  Work only inside the worktree. Remove the worktree after merge
  (`git worktree remove <path>`).
- **Why it matters.** KANSO Relay ran several workers in parallel
  (M5 had Workers B/C/D/E on separate branches); worktrees kept
  their checkouts, databases, and hook scripts from interfering.
  A shared checkout caused real incidents — see SOP-6.
- **Verify.** `git worktree list` shows one worktree per active
  branch; `git status` in the main checkout is clean while work is
  in progress elsewhere.

### SOP-2 — Stay inside the assigned scope

**Layer: [Shared]** — general work discipline; the "communication
infrastructure only" scope is Relay's (specification §7).

- **How.** The task assignment names the milestone/task id and the
  files in scope. Do not add features, refactors, or "improvements"
  outside it. If a neighbouring problem is found, note it in the
  report (or the repo's open-questions file) instead of fixing it
  silently.
- **Verify.** The diff touches only the assigned area; the review
  checks scope first.
- **Source.** KANSO Relay `AGENTS.md` (Scope): "Stay inside the
  assigned milestone and task"; the relay is communication
  infrastructure only — no task/knowledge/quota logic
  (specification §7).

### SOP-3 — A worktree path must never become a permanent install path

**Layer: [Relay]** — this rule comes from one concrete incident: the
installed hook wrapper was overridden to point at a worktree's
`hook.sh`. The generalisable lesson (a verification override must be
clearly marked, backed up, and removed after merge) is [Shared];
the hook-wrapper instance is Relay-specific.

- **How.** If verification needs to point an installed script,
  wrapper, or service at a worktree file, mark the override clearly
  (e.g. a `# VERIFICATION-ONLY` comment with task id), keep a backup
  of the pre-verification file, and remove the override (or re-copy
  from the repo) as soon as the branch merges to `main`.
- **Verify.** After merge, `grep` the installed wrapper for the
  worktree path — it must be gone.
- **Source.** KANSO Relay `reuse-measurements.md` §0: the installed
  hook wrapper was overridden to point at the worktree's `hook.sh`
  (the main checkout had the old version); the override was removed
  after merge (CHANGELOG, Unreleased, "superseded" note).

## 3. Commits

### SOP-4 — One meaningful work unit per commit; English, imperative, scope prefix

**Layer: [Shared]** — general commit discipline; the `<milestone>/<area>`
prefix convention and the cited hashes are Relay's.

- **How.** Message format: `<scope>(<area>): <imperative summary>`,
  e.g. `m2(queue): add lease renewal`, `m5f(responsive): fix
  dead-letter table overflow at 360px`. Reference the milestone/task
  id in the message when one exists. One work unit per commit —
  split a mixed change (fix + docs + test) into separate commits
  when they are independently reviewable.
- **Real examples from KANSO Relay history:**
  - `fdb70fc reuse(verify): verify Native Hook end-to-end on the real harness`
  - `874114d m5f(responsive): fix QueuesPage request storm burning admin rate-limit budget`
  - `fa35a36 m4(bootstrap): fix lockfile drift and bootstrap EPERM handling`
  - `e40f659 m5f(acceptance): record re-verified M-1/M-2 PASS in acceptance record (WAKE-REUSE-2026-12-08)`
- **Verify.** `git log --oneline` reads as a list of reviewable
  units; each commit builds and passes its own tests where feasible.

### SOP-5 — Update CHANGELOG.md in the same change

**Layer: [Shared]** — general changelog discipline (Keep a Changelog);
the Unreleased-section convention is Relay's.

- **How.** Every change of note (behaviour, docs, verification
  result) adds an entry to the `## [Unreleased]` section in the
  same commit (or the same branch at the latest). Format: Keep a
  Changelog. Record numbers, not adjectives: test counts, latencies,
  message counts.
- **Verify.** The merge checklist asks "is CHANGELOG updated?"; a
  branch with user-visible change and no CHANGELOG entry is
  incomplete.
- **Source.** KANSO Relay `AGENTS.md` (Commits); CHANGELOG.md
  Unreleased section carries the full WAKE-REUSE verification
  summary with exact figures (185 messages, 185 acked).

## 4. Parallel work and shared resources

### SOP-6 — Parallel workers share nothing mutable: dedicated scratch DB per workstream

**Layer: [Harness]** — the rule exists for parallel harness workers
sharing one machine. On a single-worker project the same isolation
still applies between runs (ES-7), but the dedicated-DB-per-workstream
machinery is harness-driven.

- **How.** Each workstream gets its own scratch database (distinct
  name, e.g. `kanso_relay_hook_verify` vs the dev DB), its own
  worktree, and its own state directories. E2E suites share one
  scratch DB **within** a run and must run `--runInBand` (each suite
  drops and re-creates it in `beforeAll`); never run suites in
  parallel against the same DB.
- **Verify.** Two workstreams running at once both pass; a run from
  a clean shell and a run from a shell with dev env exported give
  identical results (see ES-7).
- **Source.** KANSO Relay: "a parallel run dropped the shared
  scratch DB" (M5 incident, `reuse-measurements.md` §12); the
  verification runs used a dedicated scratch DB
  `kanso_relay_hook_verify` and ran with no other worker concurrent.
  Strategy.md §7: `pnpm test:e2e` always `--runInBand`.

### SOP-7 — Coordinate through the task ledger, not through shared checkouts

**Layer: [Harness]** — coordinator/worker reporting through a task
ledger is the Muse multi-agent coordination method; the underlying
principle (the merger re-verifies, the worker's numbers are not
authoritative) is [Shared].

- **How.** Each worker reports: branch, base commit, files changed,
  test command + result (exact counts), raw-data paths. The
  coordinator merges, re-runs the full verification on `main`, and
  records the merged result — the coordinator's numbers are the
  authoritative ones, not the worker's.
- **Verify.** The acceptance record names the run (command, suites,
  counts, PostgreSQL version) and who verified it independently.
- **Source.** KANSO Relay M5 acceptance record §3: "All worker
  results are in this file (filled by the coordinator … from the
  merged `main` verification run: lint pass, build pass, unit …
  99/99 …)". Hanah re-verified the reuse numbers independently and
  recomputed median/p95 from the raw JSONL.

## 5. Review and merge

### SOP-8 — Every merge is reviewed; the reviewer checks result and evidence, not the report

**Layer: [Shared]** — general review discipline; the coordinator
re-running verification on the merged `main` is the [Harness]
instantiation of it.

- **How.** The reviewer (Chief Agent or designated reviewer) runs
  the tests, reads the diff, and recomputes key numbers from raw
  data — never accepts a prose claim alone. Review checks, in order:
  1. scope (SOP-2); 2. tests pass (quality-gates.md QG-1);
  3. docs updated in the same change when behaviour/API/operations
  changed; 4. no secret in the diff; 5. CHANGELOG updated (SOP-5);
  6. ADR added if a decision was made (ES-10).
- **Verify.** The merge commit message names the reviewer and the
  verification run; the acceptance record cites the merged-run
  numbers.
- **Source.** KANSO Relay `AGENTS.md` (Review, Before merge);
  acceptance record §4: Hanah verified independently (main
  `302eff1`, tree clean, 335 files; lint clean; build pass; unit
  API 140/140; e2e 100/100; latency recomputed from raw data and
  matching exactly).

### SOP-9 — Merge only on green; never merge on a red required check

**Layer: [Shared]** — general merge discipline. The checks themselves
are the gates in `quality-gates.md` (QG-1–QG-3) and the "Before merge"
list in `AGENTS.md`; this rule adds only the merge procedure.

- **How.** The "Before merge" checklist (AGENTS.md) is a gate, not
  a suggestion: the gates are defined in `quality-gates.md` (QG-1–
  QG-3) — lint, typecheck, build, unit/integration/e2e tests,
  migrations applying cleanly and reversibly, no secret in the
  diff, docs updated, CI green. A red check blocks the merge even
  if the failure "looks unrelated" — investigate first; if it is
  genuinely unrelated, record the evidence and fix it separately,
  then merge.
- **Verify.** CI status on the branch; the merge commit exists only
  after all checks pass.
- **Source.** KANSO Relay `AGENTS.md` (Before merge); strategy.md
  §5 ("No merge on a red required check").

### SOP-10 — No force push, no history deletion on `main`

**Layer: [Shared]** — general history discipline; canonical home of
this rule (GW-3 cross-references it).

- **How.** `main` is append-only. Fix a bad merge with a revert
  commit, not a rewrite. The same rule applies to any shared
  knowledge repo the project syncs to.
- **Verify.** `git log main` is linear history with merge commits;
  no `--force` in the record.
- **Source.** KANSO Relay `AGENTS.md` (Repository); knowledge
  governance: "no force push, no history deletion".

## 6. Documentation discipline

### SOP-11 — Docs updated in the same change as the behaviour

**Layer: [Shared]** — general documentation discipline.

- **How.** When behaviour, API, or operations change, update the
  affected doc (specification, architecture, ADR, deployment, or
  recovery doc) in the same branch, same PR. A doc that describes
  the old behaviour after the code changed is a defect, not a
  follow-up.
- **Verify.** The review checklist asks "which docs does this
  change affect, and are they updated?".
- **Source.** KANSO Relay `AGENTS.md` (Before merge, item 5).

### SOP-12 — Correct stale records in place, keep the old verdict as history

**Layer: [Shared]** — general record-correction discipline; the
ADR-0014 worked example is Relay's. See also ES-11 (correcting a
wrong verification conclusion) — SOP-12 is the document-level
companion, ES-11 the verification-level one.

- **How.** When a document is found to be wrong (stale remote name,
  wrong mechanism, superseded numbers): correct it, state what was
  wrong and why, keep the old text marked as superseded/history
  rather than deleting it, and fix **every** document that carried
  the wrong claim in the same change.
- **Verify.** `grep` the repo for the stale claim after the fix —
  zero remaining occurrences.
- **Source.** KANSO Relay: ADR-0014's correction listed every doc
  it touched (acceptance record M-1, recovery-verification §1.1(a),
  milestone-5-recovery §1, hook.md §4.2/§5, hook README);
  `AGENTS.md` notes the superseded assumption
  (`heijiboy/kanso-relay` → `kansoplant/kanso-relay`) and says "if
  any doc still says `heijiboy/kanso-relay`, treat it as stale and
  fix it".

### SOP-13 — Commit attribution: one identity per worker/agent

**Layer: [Harness]** — the rule is the Muse harness working method:
several workers in parallel on one machine; the identity is what
makes their work distinguishable.

- **How.** Every commit carries the identity of the agent/worker
  that made it: a distinct `git user.name` / `user.email` per
  worktree/agent, set before the first commit. A shared machine is
  not a shared identity. Never commit as another agent. The
  coordinator's merge log records who verified what, but it does
  not replace per-commit attribution.
- **Verify.** `git log` on a workstream shows distinct authors per
  worker; a reviewer can tell who did what without asking.
- **Source.** KANSO Relay: ~150 commits in under 19 h under one
  identity (independent technical review §5 — a process
  observation, not a code defect). Attribution was unreadable;
  this rule fixes it going forward. It does not rewrite the old
  history (no history rewrite on `main`, SOP-10).

## 7. Removed rules

No whole rule ID was removed: all 13 SOP rules survived review with
evidence. One duplicated restatement was removed in this
formalisation, and two suspected duplicates were checked and kept as
cross-references (see also `engineering-standard.md` §8 for the same
list):

- **Removed — merge-gate checklist restatement in SOP-9 (this
  document).** SOP-9 repeated the QG-1–QG-3 gate contents
  (lint/build/test commands, migrations, secret scan, docs, CI).
  Trimmed to a cross-reference; QG-1–QG-3 are canonical for the
  gates, SOP-9 keeps only the merge procedure. Reason: duplicate of
  the gates.
- **Checked, kept — no-force-push line in `github-workflow.md` GW-3.**
  GW-3 states the rule in one line and already cross-references
  SOP-10 as canonical; it is not a restatement. No change.
- **Checked, kept — "never push secrets" sentence in
  `github-workflow.md` GW-7.** The sentence applies ES-8 in the push
  context; GW-7's distinct content is the ban on syncing a whole
  agent's memory or operational state into a shared repo. No change.

## 8. Limits of this SOP (not yet applicable)

- **No production deployment step.** This SOP covers development
  to merge only. Deployment, go-live, and rollback live in
  `docs/deployment/production.md` (KANSO Relay) and require a
  separate Owner approval (D-9); no production run of this SOP
  exists yet.
- **No CI run has ever been observed.** CI is configured
  (`.github/workflows/ci.yml`) but the repo has no working remote
  push, so the "CI green" gate in SOP-9 has only ever been checked
  locally. Until the first green CI run on the remote, treat the
  gate as "local checks green + CI configured".
- **Coordinator capacity.** The SOP assumes a coordinator who
  re-verifies merges independently (SOP-7/8). On a one-person
  project, the same person must still do the independent re-run —
  the re-run is the control, not the job title.

## 9. P0 bổ sung từ Muse4AI — bản nháp 2026-12-10, chờ Owner duyệt

> **Trạng thái:** bổ sung P0 theo báo cáo so sánh Muse4AI vs KANSO Relay
> (`docs/research/muse4ai-comparison-2026-12-10.md` §4 A1–A2, §8 P0),
> Owner anh Trần đồng ý thực hiện ngày 2026-12-10. **Chỉ là tài liệu/chuẩn,
> không đổi code Relay, không đổi API, không đổi 14 tiêu chí A1–A14, không
> đồng bộ GitHub trước khi Owner duyệt cùng Agent Standard v0.1.**
> Chi tiết đầy đủ ở Agent Standard v0.1 §9a/9b/9c (P0-A1/P0-A2) và
> `engineering-standard.md` §10 (P0-A1/P0-A2/P0-A3); mục này chỉ là
> checklist thao tác cho người thực hiện.

### SOP-P0-1 — Checklist xuất Bundle / snapshot trước khi đổi môi trường

**Layer: [Shared]** — thao tác của Hanah (Chief Agent); agent được khôi
phục không tự xuất bundle của mình.

- **How.**
  1. Đóng băng nhiệm vụ của agent đó: dừng giao việc mới, đánh dấu nhiệm
     vụ chưa xong là `đang chờ khôi phục`.
  2. Xuất Identity Bundle mới nhất (đủ 9 thành phần, `manifest.yaml`
     kèm SHA-256 từng file) + checkpoint Operational State mới nhất.
  3. Ghi bundle version (`v<major>.<minor>`), ngày giờ xuất + múi giờ,
     người xuất, trạng thái agent, mã nhiệm vụ đang dở.
  4. Giữ tối đa 30 snapshot mới nhất; export ZIP khi cần chuyển máy
     (không secret, link có thời hạn ngắn, chỉ Hanah xuất).
- **Verify.** Bundle thiếu thành phần, thiếu manifest hoặc thiếu checksum
  thì chưa đủ điều kiện, không nhập. Không gửi Bundle qua tin nhắn Relay.

### SOP-P0-2 — Checklist đổi tài khoản / đổi harness 7 bước

**Layer: [Shared]** — làm theo Agent Standard §9c (P0-A2), theo thứ tự.

- **How.** (1) Back up → (2) Read target → (3) Plan (liệt kê file ghi
  mới / đã giống / giữ lại / xóa + chọn `merge` mặc định hoặc `clean`
  có lý do ghi rõ) → (4) Write → (5) Read back and compare (đọc lại
  từng file, so nội dung + SHA-256) → (6) Attach (cấp lại quyền qua
  Secure Vault/connector) → (7) Record (ngày đổi, cũ → mới, bundle
  version, chế độ, đếm `written / already same / kept / deleted`).
- **Verify.** Fail ở bước nào thì dừng ở bước đó, ghi
  `Stopped at step {bước}`; agent ở yên chỗ cũ; retry từ bước đã fail,
  undo bằng restore snapshot trước khi đổi. Chạy checklist 4 điểm
  (§9d: danh tính, tri thức, quyền hạn, trạng thái nhiệm vụ) khớp rồi
  mới chuyển agent về `ready` và giao việc lại. Không lặp hành động
  không đảo ngược khi chưa xác minh bằng hiện trạng thực tế.
