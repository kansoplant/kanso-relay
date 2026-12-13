# KANSO Relay — Post-MVP development roadmap

Status: **Draft proposal for Owner review** (brainstorm, 2026-12-12). This
document proposes an order for post-MVP work after M5. It does not change the
completed M1–M5 acceptance record in `docs/specification.md`, and no roadmap
item is approved until the Owner accepts it after review.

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

## 4. Cross-cutting rules for every milestone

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

## 5. Deliberately unresolved decisions

If approved, the roadmap would fix sequence and boundaries, not every
implementation detail. These choices remain milestone decisions backed by a
spike and ADR:

- Exact JSON Schema vocabulary/package and whether generated TypeScript types
  or hand-authored discriminated unions are authoritative (M6).
- Streaming-encryption format and upload chunking thresholds (M7).
- Production storage provider and deployment topology (M7/operations).
- Viewer identity and content-grant model (M8).
- Polling versus SSE/AG-UI/WebSocket for live UI updates (M8).
- Human authentication/session provider (M9).
- First supported external provider and whether a Zalo connector is official
  OA or experimental personal-account automation (M10).
