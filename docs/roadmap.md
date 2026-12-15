# KANSO Relay — Post-MVP development roadmap

Status: **M6–M10 direction and order Owner-approved 2026-12-13**
(brainstorm 2026-12-12, standardised 2026-12-13). This document is the **canonical roadmap** for
KANSO Relay. The root `ROADMAP.md` is a pointer to this file and must not
carry a second, diverging roadmap. This document records the
Owner-approved direction and order for post-MVP work after M5. It does not change the completed M1–M5 acceptance
record in `docs/specification.md`. Owner approved standardising this
document on 2026-12-13 and approved the M6–M10 direction and order
on 2026-12-13. The numeric wire limits in M6 and ADR-0019/0020 remain
**Proposed / pending Owner approval**; implementation of each
milestone still needs its own approval after the prior gate.

## 0. Current state (2026-12-13)

Baseline evidence, recorded as fact rather than future deliverables:

- PR #2 (Orca wake pool launcher) merged to `main` as `30599cb`;
  PR #3 (Relay channel-routing workflow: one-command receive/send,
  config-driven sender/recipient allowlists, routing policy in
  `AGENTS.md`) merged as `d277db7`.
- Trial deployed to `d277db7` on the Owner's Windows machine
  (Docker/Linux); health and database `ok`, no pending migrations,
  Finance containers untouched, backup and rollback point recorded
  before deployment.
- `AUTO_LAUNCH_ENABLED=true` for the orca-wake watcher; fallback
  automation remains **off**.
- Stability monitoring runs every 30 minutes, exception-only
  reporting (health, dead-letter growth, stuck/growing pending)
  (Owner-approved 2026-12-11; run evidence in Hanah's stability-watch
  state record, latest checks 2026-12-13).
- Wake quota measured after PR #3 (Codex report via KANSO Relay,
  2026-12-13): one real wake costs 1 tool call and about 9.7 seconds
  on the Codex side (17.4 seconds including the Orca mailbox check),
  versus a >90 second multi-tool-call baseline observed the same
  morning. Single measurement; re-measure during Gate 0.
- Known baseline queue state is recorded in the stability-watch
  audit record held by Hanah (cross-agent counts are not reproduced
  here; see the access boundary in `AGENTS.md`). One agent has no
  wake hook and checks Relay only when the Owner reminds her, so
  waiting entries for that agent are expected, not instability.
- **Fresh pool-opening is not yet proven.** The first auto-launch
  test reused the already-open Codex terminal (delivery/claim/ACK,
  one wake, one terminal and lease returning to 0 all passed), so it
  did not prove that the pool opens a fresh terminal. Proof is
  scheduled after the current quota-exhausted session closes
  naturally (Owner decision 2026-12-13); see Gate 0. Until that
  proof exists, fresh pool-opening remains an open Gate 0 criterion,
  not an achieved capability.

## 1. Product boundary

KANSO Relay remains communication infrastructure: durable delivery,
mailboxes, identity, authorisation, message content and temporary attachment
exchange. It does not become a task manager, knowledge base or document
management product.

In particular, file exchange does not add Google Drive-like folders, document
versioning, collaborative editing, classification, long-term records
management or content search. Those capabilities belong to an external
document system and may later be referenced through an adapter.

The delivery guarantee remains at-least-once with idempotent processing. No
milestone may describe it as exactly-once delivery.

## 2. Reuse before invention

The implementation should reuse established concepts without importing an
entire external product into the Relay core:

- A2A `Message`/ordered `Part` semantics for text, files and structured data;
  do not import A2A Task or Artifact lifecycle into Relay.
- CloudEvents-style versioned envelope and extension discipline where useful;
  Relay keeps its own queue and delivery semantics.
- Matrix's upload-first media reference model and Chatwoot/Active Storage's
  pluggable storage-provider boundary.
- JSON Schema plus a TypeScript validator such as Ajv for wire validation;
  selection and dependency approval occur in M6.
- AG-UI and `assistant-ui` are candidates for the dashboard edge in M8, not
  persistence or delivery dependencies.
- Vercel Chat SDK's adapter/capability pattern is a candidate for external
  channels in M10.

Each dependency must pass license, maintenance, security and bundle/runtime
fit review before adoption. Compatibility with a standard is preferred over
coupling the database schema to that standard's full SDK.

## 3. Ordered roadmap

```text
Gate 0: operational baseline
          ↓
M6: canonical typed messages
          ↓
M7: assets, images and files
          ↓
M8: read-only conversation UI
          ↓
M9: human participation
          ↓
M10: external protocol/channel adapters
```

Later milestones may begin design research early, but implementation does not
cross the preceding milestone's acceptance gate.

### Gate 0 — Preserve the operational baseline

Goal: start feature expansion only from a reproducible, recoverable M5 base.

Deliverables/evidence:

- Required CI checks are green from a clean checkout.
- Current text send → claim → renew/ack path remains verified.
- Trial backup and restore evidence covers PostgreSQL and the current secrets
  custody procedure.
- A real-agent probe verifies both directions without exposing tokens or
  message content in logs.
- Deployment verification uses only the operator agent's own Relay token and
  explicitly authorised public/operational checks. Host or deployment access
  does not grant database, server-config, environment-file or other-agent
  mailbox access; aggregate/cross-agent queue statistics require separate
  Owner approval and an audit record.
- Remaining production-readiness gaps are recorded rather than silently
  reclassified as complete.
- Fresh-terminal auto-launch proof: after the quota-exhausted Codex
  session closes, one real message must open exactly one fresh Pool
  terminal, claim/process/ACK, and return the lease to 0. Until this
  passes, pool-opening is recorded as unproven, not complete.
- Stability-gate evidence accumulates from the 30-minute monitoring
  (dead-letter count versus the recorded baseline in Hanah's
  stability-watch audit record, stuck pending excluding the known
  no-wake-hook waiting pattern, wake latency/tool-call
  cost versus the 9.7 second / 1 tool call measurement). The Owner
  decides the gate duration and declares Relay stable; Agent Relay
  polling stays as backup until then. **[Decided sequencing
  2026-12-11]**

Gate: no schema expansion merges while a required baseline check is red.

### M6 — Canonical typed messages

Goal: replace the text-only wire model with a versioned, ordered multipart
content model while preserving all queue semantics.

Scope:

- Define a KANSO-owned message envelope with `schemaVersion`, message/thread
  identity, sender, timestamps and correlation/reply relationships.
- Keep event meaning separate from content meaning: for example,
  `message.created` is an event; `text` or `data` is a content part.
- Introduce ordered `parts[]`; M6 implements `text` and structured `data`.
- Reserve versioned schemas for `file`, `image` and external resources, but do
  not implement binary transfer in M6.
- Validate incoming content against a published JSON Schema and size/depth
  limits before encryption and persistence.
- Preserve provider-specific identifiers only in namespaced, bounded
  extensions; never persist an unbounded raw provider payload as the core
  message.
- Keep the existing text API compatible by translating `text` to one text
  part. Migration is additive and reversible; existing encrypted messages
  remain readable.

Acceptance gate:

- Existing text clients pass unchanged.
- Text and structured-data round trips pass through send, claim, retry, renew
  and ack.
- Unknown part/schema versions fail predictably without poisoning a batch.
- Duplicate idempotency keys still produce one stored message and one set of
  queue entries.
- No plaintext content appears in database columns, logs, audit or dashboard.

Proposed numeric bounds **[Proposal — values need Owner approval, not
decided]**. Rationale: keep ordinary messages inside today's 64 KiB
guidance and the 256 KiB hard cap, and stop `metadata`/extensions
becoming an unvalidated second payload:

| Bound | Proposed value |
|---|---|
| Parts per message | ≤ 16 |
| `text` part size | ≤ 64 KiB UTF-8 |
| `data` part size (serialised JSON) | ≤ 64 KiB |
| `data` nesting depth | ≤ 8 |
| `data` total nodes (objects + arrays + scalars) | ≤ 4,096 |
| Envelope metadata (excluding `parts` and `extensions`) | ≤ 4 KiB serialised |
| Extensions total | ≤ 8 KiB serialised |
| Extension keys | ≤ 16, namespaced `vendor.key`, lowercase `[a-z0-9._-]` |
| Extension value size | Each value ≤ 2 KiB serialised, nesting depth ≤ 4, scalars/strings only beyond one level (no unbounded nested payloads) |
| **Total envelope size** | **≤ 256 KiB serialised, hard cap** — sum of all parts, metadata and extensions; validation rejects any envelope over the cap regardless of individual part bounds |
| Extension key allowlist | Config-driven registry in repo; unknown keys rejected, adding a key needs Hanah review, expanding to a new vendor namespace needs Owner approval |
| Correlation/reply IDs, timestamps | Fixed-format fields, not free-form metadata |

These bounds are **canonical, versioned, normative wire limits** of
the envelope contract, not deployment tuning knobs. Configuration may
only **tighten** a limit for a deployment; loosening any limit
requires a contract change: a new envelope schema version plus an
ADR update approved by the Owner. A deployment configured looser than
the canonical limit is non-conformant and must fail startup
validation.

**Byte-count basis (deterministic):** every size bound is counted in
UTF-8 bytes of the canonical JSON serialisation of the value being
bounded — object keys sorted lexicographically, no insignificant
whitespace, numbers in shortest round-trip form, strings as UTF-8
with only mandatory JSON escapes. Part bounds count the canonical
serialisation of the whole part object (including its type and part
metadata fields); the metadata bound counts the canonical
serialisation of the envelope object with `parts` and `extensions`
removed (Owner decision 2026-12-14: core metadata and extensions are
bounded separately, as in common messaging systems; extensions still
count toward the total envelope cap); the
extensions bound counts the canonical serialisation of the extensions
object; the total cap counts the canonical serialisation of the
complete envelope. The same bytes are the input to encryption, so
validation, storage and wire size agree exactly.

Exceeding a bound fails validation before encryption with a typed
error.
The per-part bounds are maxima per part, not a licence to fill every
part: 16 parts at 64 KiB would exceed the total cap, so the total
256 KiB envelope cap is the binding constraint and is checked last
over the fully serialised envelope. Extensions are bounded in total
(8 KiB), per key count (16) and per value (2 KiB, depth ≤ 4), so
they cannot become an unbounded second payload.

Related decision: ADR-0019.

### M7 — Assets, images and files

Goal: allow agents to exchange binary content without turning Relay into a
document-management system.

Scope:

- Add an `assets` module that owns asset records and lifecycle.
- Define a storage adapter contract (`put`, `get/stat`, `delete`, optional
  short-lived download URL). Implement local/volume storage first for trial.
- Use opaque KANSO `assetId` references in message parts. Physical paths,
  bucket keys and temporary signed URLs never become message identity.
- Implement upload → verify size/checksum/type → `ready` → attach. A message
  cannot publish an asset that is not ready.
- Add `file` and `image` parts. Images are assets with bounded image metadata,
  not a separate storage system.
- Authorise download from thread/message membership; storage adapters do not
  decide access policy.
- Encrypt managed attachment content at rest without giving the storage
  adapter access to the master key.
- Define attachment TTL, deletion, orphan cleanup and recovery behaviour.
- Extend backup/restore evidence to cover both database metadata and blob data
  from a compatible recovery point.

Explicitly deferred:

- S3/MinIO/provider selection for production; switching providers must not
  alter message schema.
- Folders, versions, collaborative editing, document approval and content
  search.
- Automatic import of external Drive/SharePoint resources.

Acceptance gate:

- Text + file and text + multiple image messages round-trip without loss.
- Wrong checksum, oversized, unsupported or incomplete uploads cannot be
  attached.
- An unauthorised agent cannot download an asset by guessing its ID.
- The message is not visible before every referenced asset is ready.
- Local storage can be replaced by a test adapter without changing messaging
  or queue code.
- Backup/restore recovers a sample message and its bytes with the same hash.

Related decision: ADR-0020.

### M8 — Read-only conversation UI

Goal: let authorised people observe agent conversations and render typed
content before humans can send messages.

Scope:

- Extend the existing dashboard with a conversation timeline, text/data
  rendering, attachment metadata, authorised download and delivery state.
- Introduce an explicit read-only content-access model. Normal admin scope
  remains metadata-only; content visibility is not silently added to an admin
  token.
- Start with the simplest approved transport (polling is acceptable). SSE,
  WebSocket or AG-UI requires a dedicated ADR and measured need.
- Evaluate `assistant-ui` or equivalent components for rendering/composer
  primitives; do not adopt an external library's persistence model.
- Keep reasoning/private model internals out of the normal conversation view.

Acceptance gate:

- A read-only principal sees only explicitly authorised threads.
- Text, structured data, images and files render safely; untrusted content
  cannot execute active content in the dashboard.
- Refresh/reconnect reconstructs the same ordered timeline.
- The UI cannot send, edit, delete, claim or ack messages in this milestone.
- Existing metadata-only admin pages and break-glass controls remain intact.

Before implementation: approve an ADR for viewer identity/content access and,
if applicable, a transport ADR superseding ADR-0008 beyond its M1 scope.

### M9 — Human participation

Goal: allow an authorised human to join selected conversations using the same
message model, after the read-only path is stable.

Scope:

- Add an explicit human participant identity/session model; do not reuse an
  agent messaging token in a browser.
- Allow compose, reply and attachment upload in authorised threads.
- Apply the same allowlist/thread membership, audit, rate limits, encryption,
  retention and idempotency rules as agent messages.
- Distinguish participant kind (`agent` or `human`) from organisational rank;
  Relay does not become the source of governance roles or work assignment.
- Add clear UI attribution and audit for every human-originated message.

Acceptance gate:

- A human can join only granted threads and cannot impersonate an agent.
- Human ↔ agent text/file exchange passes retry and duplicate-submission tests.
- Session revocation removes access without revoking unrelated agent tokens.
- No task lifecycle, approval workflow or knowledge-management behaviour is
  introduced through the chat UI.

### M10 — External protocol and channel adapters

Goal: connect KANSO conversations to external agents and messenger channels
without contaminating the canonical schema.

Candidate adapters, in order of risk:

1. A2A compatibility adapter for independent agent systems.
2. AG-UI adapter where a richer agent/frontend event stream is justified.
3. Official messenger APIs through a shared provider adapter contract.
4. Experimental personal-account connectors such as ZCA, isolated from the
   Relay core and never used with a critical account by default.

Scope:

- Define an adapter capability matrix: text, files, images, reply, reaction,
  edit/delete, receipts and size limits.
- Map external IDs through dedicated provider bindings; do not use them as
  KANSO message or asset IDs.
- Normalise inbound events and map outbound parts with explicit degradation
  when a provider lacks a capability.
- Isolate provider credentials and sessions from Relay's master key and agent
  tokens.
- Add loop suppression, provider rate limits, retry classification and
  reconnect/session-expiry handling.

Acceptance gate:

- Adapter conformance tests prove canonical ↔ provider round trips for every
  declared capability.
- Unsupported features degrade explicitly; no content is silently dropped.
- Duplicate provider events do not create duplicate KANSO effects.
- Disabling or removing an adapter leaves core Relay delivery operational.

### Chat feature map — direction only, not an approved milestone

Owner decision 2026-12-15: record this map in the roadmap for Codex review.
This does **not** change the approved M6–M10 scope or order, does not create
a new milestone, and does not approve implementation of the interaction
layer below. Activation, sequencing relative to M10, detailed design and
acceptance criteria each need a separate Owner decision after M8–M9 have
real usage evidence.

Foundation already placed in the approved roadmap:

- Personal and group conversations use the existing thread core; M8 adds
  the authorised read-only conversation experience and M9 lets authorised
  humans participate.
- Reply relationships are part of the M6 envelope; human compose/reply is
  M9.
- Sent/delivered/acked delivery state is exposed in M8. Agent ACK means
  processing acknowledgement, not that a human has read the message.
- File and image assets are M7; M8 renders attachment metadata and provides
  authorised download. This is a per-thread asset list, not a global file
  library.

Candidate interaction layer after M9 (**direction only; not approved for
implementation**):

- Quote, built from the reply relationship, with explicit rules for the
  excerpt shown and permission to view the original message.
- Forward, with provenance for the original message, forwarding participant
  and destination thread, plus destination-permission checks so content does
  not leak into a thread without access.
- Mention `@agent` / `@human` as an attention signal. Whether mention also
  changes wake priority or ordering is an open design decision; it is not
  a delivery condition by default because group members already receive
  queue entries.
- Reactions with add/remove and duplicate protection in the Relay core;
  M10 adapters may map them to external channels that support reactions.
- Read receipts, kept distinct from agent processing ACK.

Deliberately later, only with real need and separate approval:

- Conversation-history search. Message content is encrypted, so server-side
  search raises indexing and access-control questions; any future design
  should start from explicitly authorised threads, not system-wide search
  by default.
- A global file/image library for browsing and finding assets across
  threads. M7–M8 deliberately do not turn Relay into a Drive-like system
  with folders, versions or content search.
- Presence (`online` / `offline` / `busy`). Agent state also includes
  sleeping/waiting-for-wake and quota-blocked states, so a future design
  must distinguish reachable, busy/processing, quota-blocked and last-seen
  rather than reporting a misleading online state.
- Realtime push. M8 starts with polling; SSE/WebSocket/AG-UI remains subject
  to the M8 transport ADR and measured need. WebSocket is out of scope for
  now under the existing Owner decision and is revisited only if polling
  proves insufficient.

## 4. Operational track mapped from the former root roadmap

The former root `ROADMAP.md` (Phase 0–4, OPEN draft 2026-12-12) is
consolidated here so there is one canonical roadmap. Nothing below is
dropped; each item keeps its approval owner.

| Former item | Now tracked as | Approval |
|---|---|---|
| Phase 0: deploy remediation to trial, hook reinstall, CI green | Deploy done 2026-12-13 (`d277db7`, health/database ok, no pending migrations). Hook reinstall for lease renew-at-start: **pending verification** — not confirmed in the 2026-12-13 deployment report. CI green on current main: **pending evidence** in Gate 0 (PR #2 CI was green; PR #4 checks were pending/unstable at review) | Owner approved deployment |
| Phase 0: measure dead-letter rate, then grace-ACK decision | Gate 0 measurement; grace-ACK is an Owner semantics/security decision after data, recorded as ADR before any implementation | Owner decides; Hanah presents options |
| Phase 0: stability watch until Owner declares stable | Gate 0, running every 30 minutes | Owner declares stable |
| Section 7 verification: long-load/soak, monitoring/alert evidence, backup/restore, key rotation, host-loss recovery | Gate 0 verification campaign, in that risk order; destructive steps need explicit windows | Hanah approves test plans; Owner approves live key rotation, host-loss drill and acceptance |
| Provider-switch acceptance | After Gate 0 baseline, before production reliance; equivalence criteria defined by Hanah, verified independently | Owner approves provider/account use |
| Phase 1: production host/domain/TLS, master-key custody/rotation, admin token holder, production backup, VM/host recovery drill, fallback activation, monitoring/alerting, go-live | Production blocker closure register, reviewed as one go/no-go list; isolated PASS results do not imply production readiness | Owner owns each blocker and go/no-go |
| Phase 2: File Exchange | M7 (assets/files); entry criterion remains Relay declared stable | Owner approves milestone scope |
| Phase 2: Local Node (D-06), Storage Adapter | M7 storage adapter boundary; Local Node design stays a separate Owner decision and must not create a second official data source or violate Single Writer | Owner decides |
| Phase 3: E2EE, WebSocket push, message edit/delete, search, presence, multi-region HA, moderation, multi-instance hardening | Later product features after M6–M10 gates; WebSocket/SSE only via the M8 transport ADR; ordering by real usage | Owner approves each feature |
| Phase 4: standalone SME product, licensing, installer, multi-tenant review, pricing | After production readiness; no timeline | Owner decides |
| Tech debt: suspended agents on dashboard, no delete-agent endpoint, no handle rename | Recorded tech debt, fix later **[Decided 2026-12-12]**; dashboard filter and/or archive flow with audit trail | Hanah schedules within scope |
| GitHub collaboration standard: branch naming, scoped commits, independent review, evidence, merge ownership, App permission boundaries | Proven by PR #2/#3/#4 flow; standardise in repo `AGENTS.md`; organisation-wide rollout or permission expansion is separate | Hanah approves repo-local detail; Owner decides organisation-wide standard |
| Access-control boundary: deployment access is not data access | Cross-cutting rule (section 5) and Gate 0; aggregate/cross-agent queue statistics need Owner approval plus audit | Owner approves exceptions |

Working model for roadmap items **[Decided 2026-12-13]**: Codex
discusses implementation direction and reviews; Hanah assigns
implementation to her subagent team, coordinates and independently
verifies; finished work returns to Codex for review; merge, deploy
and automation decisions follow Owner approval rules.

## 5. Cross-cutting rules for every milestone

- One owning module per table and versioned, reversible migrations only.
- Backward-compatible rollout before removal of an old contract.
- No plaintext message/asset content, token, key or real conversation fixture
  in source, logs, audit or tests.
- Enforce least-privilege operational access: deployment authority and Relay
  data authority are separate, and cross-agent/aggregate queue inspection is
  explicitly approved and audited rather than inferred from host access.
- Unit, integration and end-to-end coverage proportional to the feature;
  failure/recovery paths are acceptance work, not a later cleanup.
- Update API, architecture, deployment, recovery and security documentation in
  the same change as behaviour.
- Do not merge on a red required check.

## 6. Deliberately unresolved decisions

The approved roadmap fixes sequence and boundaries, not every
implementation detail. These choices remain milestone decisions backed by a
spike and ADR:

- Exact JSON Schema vocabulary/package and whether generated TypeScript types
  or hand-authored discriminated unions are authoritative (M6).
- The proposed numeric metadata bounds in M6 (part count, sizes, depth,
  extension limits and key allowlist) — values are proposals until the
  Owner approves them.
- Stability-gate duration and exit criteria before M6 schema work starts,
  and the auto-launch/fallback posture during the gate (auto-launch on,
  fallback off as of 2026-12-13).
- Streaming-encryption format and upload chunking thresholds (M7).
- Production storage provider and deployment topology (M7/operations).
- Viewer identity and content-grant model (M8).
- Polling versus SSE/AG-UI/WebSocket for live UI updates (M8).
- Human authentication/session provider (M9).
- First supported external provider and whether a Zalo connector is official
  OA or experimental personal-account automation (M10).
