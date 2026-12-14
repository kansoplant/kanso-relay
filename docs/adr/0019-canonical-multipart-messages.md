# ADR-0019: KANSO-owned canonical multipart messages

- Status: Proposed (2026-12-12; standardised 2026-12-13; M6 prototype
  approved for branch development 2026-12-14, pending final Owner
  approval before merge/deploy). The admin/content boundary below is
  separately normative in specification §10 and does not depend on
  acceptance of this ADR.
- Deciders: Owner (anh Trần), after roadmap review
- Related: ADR-0004 (per-agent auth), ADR-0005 (encrypted storage), ADR-0008 (MCP transport), post-MVP roadmap M6

## Context

The MVP message contract carries one plaintext `text` field at the API edge and
one encrypted body in storage. Future Muse and Hermes agents need to exchange
structured JSON, images and files, and later expose those conversations to a
web UI and external channels.

Copying Zalo, Slack or another provider's message JSON would couple Relay to
provider-specific fields. Importing the whole A2A protocol would also bring a
Task/Artifact lifecycle that is outside Relay's communication-only boundary.

## Decision

- Relay owns a versioned canonical message envelope and its existing durable
  delivery semantics.
- Message content is an ordered list of discriminated parts. M6 implements
  `text` and structured `data`; M7 adds KANSO asset-reference parts such as
  `file` and `image`.
- Event type and content-part type are separate concepts.
- A2A Message/Part semantics and CloudEvents envelope discipline are
  compatibility references, not database or full-SDK ownership boundaries.
- Provider-specific values live in bounded, namespaced extensions or dedicated
  binding records. Raw provider payloads are not the canonical message.
- Existing text clients remain supported through a compatibility translation
  to one text part during migration.
- Schema validation, size/depth limits and version checks happen before
  encryption and persistence. Content remains encrypted at rest.
- The 4 KiB envelope-metadata bound counts core metadata only: it excludes
  both `parts` and `extensions` (Owner decision 2026-12-14). Extensions
  carry their own total/per-key/per-value bounds and still count toward
  the 256 KiB total envelope cap, so separating the bounds does not make
  extensions an unbounded second payload.
- Queue, claim, lease, ack, retry, deduplication and at-least-once semantics do
  not change with content type.
- Admin authority is not content authority. Canonicalisation does not widen
  admin access: `inspectMessage` remains metadata-only with
  `contentRedacted: true` and must not decrypt or return `text`, `parts`, or
  `extensions`. Any future content-access mechanism requires a separate
  Owner decision, design, security review, audit contract, and tests; it is
  not implied by admin tokens, dashboard access, purge authority, or
  per-instance approval for metadata inspection.

## Consequences

- Agent and UI clients gain one stable content model independent of Zalo,
  Slack, A2A or storage provider.
- Multiple ordered parts can represent text plus attachments without adding a
  new top-level message format for every combination.
- The transition requires additive schema/API work and compatibility tests for
  existing encrypted text messages.
- Extension size and accepted keys require explicit bounds to avoid making
  `metadata` an unvalidated second payload.
- Review must treat any admin-surface plaintext, decrypted part, extension
  value, or content-bearing audit/log output as a boundary violation, even
  when the caller holds an admin token.

## Alternatives considered

- **Keep only text and embed JSON/file URLs in text.** Rejected: loses typing,
  safe rendering, validation and portable adapter behaviour.
- **Copy ZCA/provider message objects.** Rejected: unstable provider coupling
  and leakage of provider auth/session concepts into the core.
- **Adopt the complete A2A SDK and Task model as Relay core.** Rejected: A2A
  task lifecycle and delivery model do not replace Relay's durable mailbox and
  are outside the approved system boundary.
- **Create one table/API endpoint per content type.** Rejected: combinations
  become difficult and every new type requires cross-cutting delivery changes.
