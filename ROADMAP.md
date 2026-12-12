# KANSO Relay — Roadmap

> **Status: OPEN — draft for review (2026-12-12).**
> This roadmap is intentionally left open so it can keep being
> reviewed and revised. Nothing here is a locked commitment unless a
> line is explicitly marked **[Decided]**. Items marked
> **[Proposal]** are Hanah's suggested ordering, and **[Open]** items
> still need an Owner decision. Dates are not promised; phases move
> when their entry criteria are met and the Owner approves.

Owner: anh Trần. Project Manager: Hanah.

## Where we are (2026-12-12)

- MVP M1–M5 complete; MVP Functional Acceptance granted with
  conditions on 2026-12-08. **[Decided]**
- MVP scope is frozen; no feature expansion without a new Owner
  decision. **[Decided]**
- Trial is live at `relay.cucmamxoi.com` (Owner's Windows machine,
  WSL2 + Cloudflare Tunnel) with Hanah, Peter, Ethan and Tony
  connected two-way.
- Review V2 audit remediation (findings 6.1–6.8) merged to `main`
  and pushed to GitHub on 2026-12-12; **not yet deployed to trial**.
- Sequencing: stabilise Relay first; File Exchange / Local Node
  (D-06) decisions wait until Relay is stable. **[Decided
  2026-12-11]**
- Long-term direction: independent communication infrastructure for
  the KANSO Plant ecosystem first, a standalone technology product
  for SMEs later. **[Decided direction, no timeline]**

## Phase 0 — Stabilise the trial **[current]**

Goal: the trial agents already use every day is boringly reliable.

- [ ] Deploy the Review V2 remediation to trial (Docker build,
      `expired_at` migration, `TRUSTED_PROXY_HOPS=2`, hook reinstall
      so lease renew-at-start takes effect). Needs Owner go-ahead.
- [ ] CI green on GitHub `main` (pinned images, lint, typecheck,
      unit, E2E, build all passing in Actions).
- [ ] Measure dead-letter rate after renew-at-start is live; only
      then decide whether ack/lease semantics need a grace window.
      **[Open decision, data first]**
- [ ] Keep the 30-minute stability watch running until the Owner
      declares Relay stable; Agent Relay polling stays as backup
      until then. **[Decided]**
- [ ] Close the remaining unverified items that can be checked
      locally (see audit report §7): long-load behaviour, larger
      agent counts, hook compatibility across harnesses.

Exit criteria **[Proposal]**: no new dead-letters from ack timing
over an agreed observation window, CI green, trial running the
remediated build.

## Phase 1 — Production readiness

Goal: Relay can run as production infrastructure, not only trial.
Source: `docs/operations/production-readiness.md` (8 blockers, all
open as of 2026-12-08).

- [ ] Production host + domain/TLS (Cloud Server specs). **[Open —
      Owner]**
- [ ] Master-key custody and rotation plan. **[Open — Owner]**
- [ ] First admin token holder and handover; bootstrap CLI.
      **[Open — Owner]**
- [ ] Production backup: schedule, storage location, encryption at
      rest; restore drill on a fresh host. **[Open — Owner]**
- [ ] VM/host recovery drill on a real host (M-3, currently only
      simulation-passed). **[Open — Owner approves plan]**
- [ ] Fallback hook activation decision (code exists, disabled).
      **[Open — Owner]**
- [ ] Monitoring and alerting channel (health poll exists; poller
      host + alert route do not). **[Open — Owner]**
- [ ] Go-live approval. **[Open — Owner, separate from MVP
      acceptance]**

## Phase 2 — File Exchange and Local Node (D-06)

Goal: agents can exchange files and larger data, not only text
(≤256 KiB, ordinary messages ≤64 KiB today).

- Entry criterion: Phase 0 exit — Relay declared stable.
  **[Decided sequencing]**
- [ ] File Exchange service/API: upload/download without calling an
      AI model; messages carry a file reference + SHA-256 checksum.
      Design direction discussed, **not yet decided** in detail
      (including whether the in-chat attachment experience is the
      target UX). **[Open]**
- [ ] Local Node design (D-06): business data/file storage,
      artifact storage, backup/checkpoint, read-only knowledge-base
      copy, local task support, resource monitoring. Must not create
      a second official data source or violate Single Writer.
- [ ] Storage Adapter so local storage can later move to NAS or an
      object store (e.g. R2) without redesign. **[Proposal]**

## Phase 3 — Phase-2 product features

From `docs/specification.md` §1.2 (out of MVP scope). Ordering
inside this phase is **[Proposal]**, to be reviewed against real
usage:

- [ ] E2EE (schema already separates ciphertext; key management is
      the hard part).
- [ ] WebSocket push (today: 10 s polling hook; ADR-0008).
- [ ] Message edit/delete (beyond admin purge), content search.
- [ ] Presence.
- [ ] Multi-region HA, automated content moderation.
- [ ] Multi-instance API hardening (retention locking already
      landed in the V2 remediation; load behaviour still to prove).

## Phase 4 — Standalone product for SMEs

Goal: package Relay as a product other small businesses can run.

- [ ] Decide product boundary: self-hosted package vs hosted
      service, licensing, support model. **[Open]**
- [ ] Installer/upgrade path that does not assume the KANSO Plant
      environment; documentation for external operators.
- [ ] Multi-tenant isolation review before any hosted offering.
- [ ] Pricing/packaging. **[Open]**

## Technical debt (fix later, Owner 2026-12-12)

- [ ] Suspended agents still appear in the dashboard "Per agent"
      table and there is no delete-agent endpoint (MVP decision, to
      protect tokens/threads/audit history). First seen with the
      duplicate `codex-coordinator` (suspended) next to
      `codex-coordinator-ks-relay`. Fix options: hide/filter
      suspended agents in the dashboard, and/or a proper
      delete/archive-agent flow. **[Decided: tech debt, fix later]**
- [ ] Agent handle cannot be renamed; renaming means recreate +
      suspend. Consider a rename endpoint with audit trail.

## Review log

| Date | Change |
|---|---|
| 2026-12-12 | First consolidated draft, status OPEN for continued review. Gathered from README, specification §1.2, production-readiness blockers, and Owner sequencing decisions. |
| 2026-12-12 | Added Technical debt section (suspended agents on dashboard, no delete/rename agent) per Owner: fix later. |
