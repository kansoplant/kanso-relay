# Reusable Standards

Status: **PARTLY FORMALISED 2026-12-08** — `engineering-standard.md`
and `development-sop.md` are **v1.1** (v1.0 reviewed against KANSO Relay
M1–M5 + WAKE-REUSE-2026-12-08 + post-MVP, main `83bdfbd`; v1.1 adds
ES-14–ES-20 and SOP-13 from the independent technical review
remediation, Codex 2026-12-08, merged to main `09987e4`; formerly
DRAFT at main `fbe5b44`). `quality-gates.md` remains **DRAFT** except
QG-7, formalised 2026-12-08. `github-workflow.md` and
`recovery-sop.md` remain **DRAFT** for a later formalisation.
These five documents distil the working method that built KANSO Relay
into a reusable set for future software projects. They are **not**
yet part of the shared knowledge base (Single Writer rule: Hanah
formalises after approval).

| Document | Status | What it covers |
|---|---|---|
| `engineering-standard.md` | **v1.1** (2026-12-08) | Architecture, code, data, secrets, ADRs, and how to correct a wrong technical conclusion (ES-1–ES-20). |
| `development-sop.md` | **v1.1** (2026-12-08) | Worktrees/branches, commits, changelog, parallel work, review and merge (SOP-1–SOP-13). |
| `quality-gates.md` | DRAFT (QG-7 formalised 2026-12-08) | Pass/fail gates: lint/build/test, integration/e2e, secret scan, criterion→test mapping, real-environment checks, milestone acceptance, independent technical review (QG-1–QG-7). |
| `github-workflow.md` | DRAFT | Repo/remote setup, App write access, branch model, CI, push/sync rules (GW-1–GW-7). |
| `recovery-sop.md` | DRAFT | Backup/rotation/restore, restart recovery, seen-but-no-worker recovery, VM-replacement drill, the fallback (RS-0–RS-7). |

55 unique rules in total (ES-20, SOP-13, QG-7, GW-7, RS×8). The
figure "75 rules" in the earlier draft report was wrong and is not
used. Every rule in the two v1.0 documents carries a layer label —
**[Shared]** (general technical standard), **[Relay]** (KANSO Relay
experience, context-bound), **[Harness]** (Muse-harness-specific
method or limit) — see `engineering-standard.md` §1. The three DRAFT
documents now carry the same layer label on every rule (added
2026-12-08); DRAFT status unchanged. Each v1.0
document has a "Removed rules" section recording what was removed
and why.

## How to use

- Start a new project by copying this directory and adapting the
  numbers (stack, TTLs, thresholds, poll intervals) — keep the
  mechanisms (named tests, recorded evidence, independent
  re-verification, no lowering of criteria).
- Every document ends with a "Limits" section listing what KANSO
  Relay had **not** verified (no CI run observed, no Dockerfile,
  no production deployment, no real VM drill; the fallback is now
  implemented per ADR-0016 but starts DISABLED and is not yet
  activated). Do not delete a limit without the evidence that closes it.
- Sources: KANSO Relay `AGENTS.md`, `docs/specification.md`,
  `docs/testing/strategy.md`, `docs/adr/` (esp. 0001, 0006, 0011,
  0014, 0015), `docs/benchmark/milestone-5-acceptance.md`,
  `docs/benchmark/reuse-measurements.md`, `CHANGELOG.md`,
  `.github/workflows/ci.yml`, and the git history
  (e.g. `fa35a36`, `874114d`, `fdb70fc`).
