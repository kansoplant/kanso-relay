# AGENTS.md — Working in kanso-relay

This file is for agents (and humans) working in this repository. It
states how work is done here. Project-level governance (Owner, Chief
Agent, Single Writer for the shared knowledge base) lives outside this
repo; this file covers the repo only.

## Repository

- Remote: `kansoplant/kanso-relay` on GitHub, active since
  2026-12-12. Work flows through short-lived branches and pull
  requests with independent review before merge to `main` (proven by
  PR #2, #3 and #4). Hanah pushes via the Muse GitHub Connector
  (snapshot commits); Codex pushes real branch history via the
  dedicated Kanso Orca Agent GitHub App, scoped to this repo only.
  Do not use `gh` CLI, personal credentials or browser login for
  repo writes.
- Branching: short-lived feature branches per work unit
  (`m1/<slug>`, `m2/<slug>`, …); merge to `main` only when the
  acceptance checks in "Before merge" pass. No force push, no history
  deletion on `main`.
- The approval record's first assumption (`heijiboy/kanso-relay`) is
  superseded: the remote is `kansoplant/kanso-relay`. If any doc still
  says `heijiboy/kanso-relay`, treat it as stale and fix it.

## Layout

```
apps/api/         NestJS service (REST + MCP) — M2+
apps/web/         React dashboard — M4 (scaffolded in M1)
apps/hook/        Bash native hook + outbox spool — M3
packages/shared/  Shared types / DTOs / constants (no secrets, no DB)
docs/             specification.md, adr/, api/, deployment/,
                  recovery/, testing/
ARCHITECTURE.md   Module map and boundaries (normative)
REMOTE.md         Remote repository status (normative for remote)
```

## Commands

```bash
pnpm install                          # install all workspaces
docker compose up -d postgres         # dev database only
pnpm --filter @kanso-relay/api start:dev
pnpm --filter @kanso-relay/web dev     # M4+
pnpm test                             # unit tests (Jest API, Vitest web)
pnpm test:int                         # integration (needs PostgreSQL)
pnpm lint                             # lint all workspaces
pnpm build                            # build all workspaces
```

Package names: `@kanso-relay/api`, `@kanso-relay/web`,
`@kanso-relay/shared` (confirm in each `package.json`; if a scaffold
uses a different name, update this file in the same change).

## Rules

### Scope

- Stay inside the assigned milestone and task. KANSO Relay is
  communication infrastructure only — do not add task management,
  knowledge management, quota management or work-assignment logic
  (see `docs/specification.md` §7).
- Do not claim exactly-once delivery anywhere (code, docs, UI).
  The guarantee is at-least-once delivery with idempotent processing
  (`ARCHITECTURE.md` §5).
- WebSocket is **not** used in M1 (ADR-0008). Do not introduce a WS
  endpoint, client or dependency without a new ADR.
- Dashboard work is M4. In M1, specify it only; do not build it.

### Code

- TypeScript strict; NestJS modules own their tables (one owner per
  table — `ARCHITECTURE.md` §4). No cross-module writes to another
  module's tables; no business logic in controllers.
- Schema changes go through a versioned TypeORM migration only.
  Never enable `synchronize: true` against shared or real data.
- No plaintext message-content column; only the `crypto` module
  touches the master key; never log message content or secrets.
- Anti-bloat and responsibility separation (ES-21/ES-22 in
  `docs/standards/engineering-standard.md`, v1.2): component ≤250
  lines, hook ≤200, controller ≤150, service/orca/hook-script ≤350,
  shared/other production module/script ≤400, test ≤600, counted
  over hand-written source in `apps/`/`packages/`/`scripts/` with
  only generated output registered at an exact path with generator,
  regeneration command and locally verified SHA-256 content digest,
  provenance-registered vendor with a pinned, locally verified SHA-256 tree digest
  (`generatedExemptions` / `vendorExemptions` in
  `scripts/line-count-baseline.json`),
  lockfile/snapshot exemptions — an unregistered `vendor/` path
  counts as hand-written.
  Component displays, hook thinks; controller is reception, service
  is kitchen. The 23 baseline files over ceiling after the M6 reconciliation audit
  2026-12-15 are grandfathered under a no-net-growth ratchet, split before M7;
  exceptions need reason, owner, follow-up, `created`, `expires`
  and next `milestone`/`milestoneDate`, expiring no later than
  30 days after creation or that milestone, whichever is sooner
  (Owner approval on auth/crypto/queue/admin surfaces). Checked by
  `pnpm check:line-counts` against
  `scripts/line-count-baseline.json` (baseline ratchet + exemptions).
  `.github/workflows/ci.yml` configures `test:line-counts` and
  `check:line-counts` for pull requests targeting `main` and pushes to
  `main`; this repository does not assert that a remote run has occurred.
  Admin authority is
  not content authority: never add or widen an admin decrypt path;
  the metadata-only inspect boundary is normative in specification
  §10 on the M6 branch and is not yet main behaviour.

### Secrets

- **Never commit** secrets, credentials, the master key, agent/admin
  tokens, or real conversation data. No `.env` files, no keys in code,
  tests, fixtures or docs. Use `.env.example` with placeholders only.
- Master key and tokens come from the environment / secret store.
  If you find a secret committed, stop, report it, and rotate it —
  do not just delete the file and carry on.
- Test data is simulated only. No real agent messages in fixtures.

### KANSO Relay wake authorization

- Route KANSO exchanges and handoffs with `muse-hanah` through KANSO
  Relay. Use Orca orchestration only for worker, worktree, or terminal
  coordination. Send to Hanah through Orca only when the Owner explicitly
  names Orca as the channel. If the channel is unclear, ask; never guess.
  Never duplicate one message across Relay and Orca unless requested.
- Standing Owner authorization: a woken agent may run
  `node scripts/relay-agent.mjs` to claim, read, and ACK its KANSO Relay queue
  entries from senders listed in `config/relay-agent.json`, using the
  configured token resolved from `.local/relay-agent.local.json`. The
  committed allowlist defaults to `muse-hanah` only; expanding it requires
  separate Owner approval. The command enforces that sender boundary and
  must never print the token or pass it on a command line.
- While the current Coordinator is active, proactively check pending work with
  `node scripts/relay-agent.mjs --check` between bounded external waits (for
  example every 60 seconds), after long commands and before ending a turn.
  This mode returns allowlisted pending metadata only; it does not claim/ACK.
  Handle pending IDs through the authorized inbound workflow at a safe boundary,
  without overlapping readers. Fenced/bootstrap/retired terminals must not check
  or receive; never bypass their guard or start an unsolicited background reader.
- This standing authorization does not authorize repository edits,
  deploys, automation enablement/state changes, or secret handling
  beyond reading the configured Relay token for that bounded workflow.
  Those actions require separate Owner approval relayed by Hanah.
  Message-content decisions remain subject to the agent's security
  review.
- Deployment or host access is not Relay data access. Use only the
  current agent's configured token for Relay operations; do not inspect
  server configuration, database rows, environment files, or another
  agent's mailbox/data to verify a deployment. Aggregate or cross-agent
  queue statistics require explicit Owner approval and an audit record.
- Relay remains transport-only: authentication, allowlist enforcement,
  queueing, leases, and ACK state. Processing policy belongs to the agent
  and these repository instructions, not to Relay message transport.
- `relay-agent.mjs` is inbound only: receive, claim, read, and ACK.
  `relay-send.mjs` is outbound only: verify an allowlisted recipient and DM,
  then send with an idempotency key. Never substitute
  `orca orchestration send` when Relay fails; fail closed and report the
  error. Every successful outbound report must state transport, recipient,
  message ID, thread ID, and status.
- Keep `AUTO_LAUNCH_ENABLED` and the fallback wake configuration at
  their existing values unless separately approved.

### Orca-managed coordinators and children

- This guidance applies only to coordinators and child agents started and
  managed through Orca. It does not apply to Hanah's subagent team or other
  agents that do not use Orca.
- The canonical Coordinator workspace stays checked out on `main`, remains
  clean, and is used for coordination rather than milestone implementation.
  Before receiving or dispatching work, verify the branch explicitly; a
  detached HEAD or task branch is a stop-and-reconcile condition. Never move
  the Coordinator onto a child's task branch to resume that task.
- For KANSO Relay coordination, the coordinator identity is
  `codex-coordinator-ks-relay`. Keep that identity stable when resolving the
  exact Orca workspace/recipient; do not route by whichever Codex terminal is
  active.
- Hanah coordinates with the Codex Coordinator as the single point of contact.
  The Coordinator owns communication, handoff, and accountability to Hanah,
  and independently decides whether/how to delegate to Orca children. Hanah
  does not dispatch or manage the Coordinator's children; child status and
  results flow back through the Coordinator.
- Hanah and the Coordinator exchange task packets, decisions, status, and
  final handoffs through KANSO Relay. Orca mail is reserved for Coordinator ↔
  child supervision unless the Owner explicitly names Orca as the Hanah
  channel. The Coordinator claims/ACKs its own Relay queue, validates the
  instruction, dispatches children, independently checks their evidence, and
  sends the consolidated result back through Relay.
- Stale wake notices: if an Orca wake/orchestration notice points at a
  dead terminal (`stable_pane_required` / `terminal_handle_stale`, no live
  pane or active Dispatch), the Coordinator ignores that notice and claims
  its KANSO Relay queue directly. The Relay messages themselves are not
  lost; do not wait for a re-wake, do not restart Orca blindly, and do
  not treat the stale handle as the Coordinator's identity.
- Orca hierarchy belongs to the workspace, not to a `codex-tk` terminal. For
  a real child, first create an Orca worktree with an explicit Coordinator
  parent, for example `orca worktree create --name <task> --parent-worktree
  current --setup inherit --json`. Do not pass `--agent`: the Pool lease must
  choose the account before Codex starts. Capture the returned exact worktree
  selector and verify its `parentWorktreeId` points to the Coordinator.
- Before opening a Codex child, use the existing Pool configuration from the
  canonical workspace: `KANSO_POOL_URL` and `KANSO_POOL_TOKEN_FILE` (resolve
  `.local` relative to the workspace root, not a child worktree). Read the
  token file without printing or persisting its contents. Check Pool health
  with `GET /api/v1/health`, then call `POST /api/v1/leases/acquire` so Pool
  selects and reserves an eligible profile. Do not choose a profile from a
  listing or launch a `tkN` without the matching live lease. If the task
  restricts eligible slots and Pool returns a profile outside that set, do not
  launch it; release the lease and report the mismatch to the coordinator.
- Use the acquired lease's profile/launcher pair and fixed command
  `codex-tk N -c check_for_update_on_startup=false`. Keep the lease token in
  memory only. Open the terminal in the exact child worktree, with a bounded
  title that maps task and profile (for example `child:<task>:tkN`), then bind
  that terminal to supervised orchestration with `orca orchestration
  worker-start --spec <task> --terminal <handle> --json`; omit `--worktree`
  when reusing the terminal. Once Orca provides the terminal reference,
  activate the lease with that reference; renew it on Pool's
  `renewAfterSeconds` cadence for the full time the child is active. On
  settlement, release the lease using Pool's supported outcome. Follow the
  same acquire/activate/renew/release lifecycle as the Orca watcher; never
  bypass Pool eligibility or lease ownership.
- Before dispatch, wait for Orca to confirm the Codex TUI is ready in the
  intended child worktree and that the observed terminal handle belongs to
  that exact worktree. A newly created shell, missing/unregistered handle,
  startup/update prompt, or readiness from another workspace is not ready for
  dispatch. On timeout or ambiguous identity, do not send the task; reconcile
  the lease/terminal state first.
- Do not report a child as started from `state: ready` or
  `stage: input_accepted` alone. The start is proven only when Orca reports
  `turn_started` or the bound Dispatch reports `activity: working`. If text is
  present but unsent, fail closed and follow the receipt/recovery guidance;
  never type Enter, resend the prompt, or steer the child through terminal
  input. Coordinator ↔ child follow-ups use `orca orchestration send` to the
  Dispatch, and completed children return `worker_done`, which wakes the
  Coordinator.
- Each coordinator owns the lifecycle of its own Orca children: choose the
  worktree, acquire a Pool lease, launch the leased profile, activate it against
  the exact terminal, wait for readiness, dispatch work, renew while active,
  then settle the child and release the lease. Do not let a child select or
  manage sibling slots.
- Child work belongs in the exact task worktree and branch; the Coordinator
  stays on `main`. A child reports only to its Coordinator through its Orca
  Dispatch. The Coordinator, not the child, owns the final Relay handoff to
  Hanah and records the Relay recipient, message ID, thread ID, and status.
- Every supervised task must maintain a resumable checkpoint. Use the Orca
  worktree comment for a short current-state line and an ignored local file at
  `.local/orca-checkpoints/<dispatch-id>.md` for detail. The checkpoint must
  contain the task/Dispatch/Run IDs, exact worktree/branch/HEAD, scope and
  prohibitions, completed evidence and commands, findings/decisions, current
  Pool profile and terminal handle (never the lease token), remaining work,
  and the single next resume step. Store Relay message/thread IDs and a
  bounded scope summary, never Relay message content, secrets, credentials,
  tokens, or real conversation data.
- Refresh the checkpoint after every material finding or completed review
  area, before and after a long-running command, at least every 15 minutes
  during active work, and immediately on a quota/context warning or before a
  planned handoff. "Continuous" checkpointing means preserving verified
  progress at those boundaries, not logging private chain-of-thought or every
  tool call. Coordinator checkpoints additionally map Relay thread/message
  IDs to child Dispatch IDs and last known status.
- Publish each current Coordinator checkpoint with `node scripts/coordinator-session.mjs
  checkpoint --file .local/orca-checkpoints/<task>.md` after required refreshes.
  This explicit index binds takeover to a known artifact (ADR-0025).
- On watcher retirement, stop receiving work, settle commands/children, update
  and publish the checkpoint, then attest `retire --epoch <epoch> --quiescent`
  through that helper only when no outstanding work remains. A replacement
  reads its epoch-specific packet and checkpoint, verifies evidence/HEAD, then
  submits `resume --epoch <epoch> --verified-head <HEAD>` before Relay work.
  Missing/uncertain evidence requires reconciliation; never bypass the inbound
  helper's active-terminal guard using raw requests.
- If that fenced predecessor is already dead, the watcher may substitute only
  a confirmed-absence receipt: the exact worktree terminal list must report the
  recorded handle absent at least twice across the 330-second grace, and the
  predecessor's indexed checkpoint must still match its terminal, clean
  main/HEAD and the 30-minute bound. Reappearance resets the proof. Unknown
  liveness, malformed observations or stale/changed evidence remain blocked;
  the replacement must still verify the packet and explicitly `resume` before
  Relay work is delivered.
- A replacement agent must read the latest checkpoint, verify the recorded
  HEAD and material evidence, and continue from the stated next step. It must
  not blindly trust findings or claim checks it did not verify. If the
  checkpoint is absent, stale, mismatched, or contains prohibited data, stop
  and reconcile rather than restarting or forwarding it. Delete or archive
  local checkpoints only after the task is settled, the Relay handoff is
  confirmed, and the Pool lease is released.
- `orca terminal create` does not accept a parent relationship. Starting a
  Pool-leased terminal in the Coordinator worktree therefore creates a sibling
  tab, not a nested child, and must not be used for delegated child work. If a
  task must intentionally share the Coordinator worktree, record that Orca
  cannot represent it as a child and use the bounded title plus an explicit
  task/profile/terminal mapping instead of claiming nested hierarchy.
- The Relay Orca wake adapter in `apps/orca-wake/README.md` documents its
  Pool lease and TUI readiness checks for waking the exact configured Relay
  recipient. It does not currently own general child creation. Do not assume
  the watcher reserves a slot for arbitrary coordinator children; use the
  supported Pool/Orca launch flow and never bypass Pool health/eligibility.
- Preserve existing `AUTO_LAUNCH_ENABLED` and fallback settings. Enabling,
  changing, or deploying watcher automation still requires separate Owner
  approval.

### Commits

- One meaningful work unit per commit; message in English, imperative
  mood, with scope prefix, e.g. `m2(queue): add lease renewal`.
- Reference the milestone/task id in the message when one exists.
- Update `CHANGELOG.md` (Unreleased section) in the same change when
  behaviour or docs of note change.
- A new architectural decision needs a new ADR in `docs/adr/`
  (next number, template: Context / Decision / Consequences /
  Alternatives considered) — decisions are not buried in commit
  messages.

### Before merge

1. `pnpm lint` and `pnpm build` pass.
2. `pnpm test` passes; new behaviour has tests (see
   `docs/testing/strategy.md` for the required level).
3. Migrations (if any) apply cleanly to a scratch database and are
   reversible.
4. No secret in the diff (check `git diff` for tokens, keys, `.env`).
5. Docs updated in the same PR when behaviour, API or operations change
   (specification, architecture, ADR, deployment or recovery docs as
   applicable).
6. CI is green. Do not merge on a red required check.

### Review

- Every merge to `main` is reviewed (by Hanah or a designated
  reviewer agent). The reviewer checks the result and evidence, not
  just the report: run the tests, read the diff.
- Two rework rounds on one task are the threshold to re-evaluate:
  continue fixing, change method, reassign, or escalate — not to
  loop indefinitely.
