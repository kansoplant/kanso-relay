# M6 canonical typed messages — integration prototype

Status: **branch implementation for review; not deployed and not a merge approval**.
Gate 0 monitoring continues in parallel. ADR-0019 and the numeric bounds remain
subject to final Owner approval.

## Current baseline reviewed

- `main` reviewed: `b8c0a7594b9c2831c3447840ccf7d354b67587c3`.
- Branch `m6/canonical-typed-messages` carries this prototype for review.
- REST send is `POST /threads/:threadId/messages` with
  `{ text, idempotencyKey }`; `MessagingService.sendMessage` validates text,
  checks membership/allowlist, encrypts the plaintext text, inserts one
  `messages` row and one queue entry per recipient in one transaction.
- Claim/inbox decrypts `messages.content_ciphertext` and returns `text`.
- Storage has no content-format discriminator. Existing ciphertext therefore
  must be interpreted as legacy plaintext text during migration.

## Prototype delivered

`packages/shared/src/message-envelope.ts` provides the shared contract and
pure functions:

- `validateMessageEnvelope` — schemaVersion 1, server-assigned
  `messageId`/`threadId`/`senderAgentId`/`createdAt`, ordered `text`/`data`
  parts, bounded namespaced extensions, correlation/reply UUIDs, deterministic
  size/depth/node checks.
- `normalizeSendMessageInput(input, metadata, options)` — accepts exactly one
  of legacy `text` or canonical content fields, rejects client-supplied
  metadata/unknown fields, and returns canonical JSON bytes to encrypt.
  `metadata` comes from the server/persisted row, never from the client.
- `decodeStoredMessageContent(format, plaintext, metadata, options)` — wraps
  `legacy_text` rows in memory with row metadata and validates
  `canonical_v1` rows after decryption, including exact metadata agreement
  with the row.
- `projectClaimMessage` — additive claim/inbox projection with metadata,
  `parts`, plus the legacy `text` compatibility field.
- `canonicalJson` / `utf8ByteLength` — sorted keys, no insignificant
  whitespace, dependency-free UTF-8 counting (no `TextEncoder`, `Buffer` or
  DOM lib assumption); validation, encryption input and
  `content_size_bytes` use the same bytes. Lone surrogates are rejected.
- `MESSAGE_ENVELOPE_JSON_SCHEMA` and
  `packages/shared/src/message-envelope.schema.json` — published JSON Schema
  (draft 2020-12) for the stored v1 envelope. Runtime validation additionally
  enforces the extension registry, canonical byte bounds, data depth/node
  bounds, shallow extension values and row-metadata agreement, which JSON
  Schema alone cannot express.

Extensions fail closed: a key must be lowercase namespaced
(`vendor.key`, max 128 chars) and present in the configured registry. The
canonical registry (`MESSAGE_ENVELOPE_EXTENSION_REGISTRY`) contains
`kanso.routing` (flat client-routing metadata
`{origin_chat_id, task_id, report_kind}`, stored/forwarded without Relay
interpreting it);
duplicate or malformed registry entries are rejected. Extension values are
scalars, or one flat object/array whose children are scalars only.
Deployment limit options may only tighten the canonical bounds; loosening
fails validation. The metadata byte bound counts the envelope without
`parts` and without `extensions` (Owner decision 2026-12-14, synced in
roadmap and ADR-0019); extensions are bounded separately in
total/per-value and still count toward the total envelope cap.

UUID casing is unified: input UUIDs may be upper- or lowercase and are
normalised to lowercase; the stored canonical envelope and its JSON Schema
are lowercase-only, and `decodeStoredMessageContent` rejects stored bytes
that are not exactly the canonical serialisation. Schema conformance is
executable, not literal inspection: `test/fixtures/
message-envelope-schema-fixtures.json` runs under Ajv draft 2020-12 (with
formats) in the shared test suite, and schema-valid fixtures must also pass
runtime validation unchanged.

## Send API integration

Keep the existing endpoint and queue transaction. Extend the DTO additively:

```json
{
  "text": "legacy client",
  "idempotencyKey": "123e4567-e89b-12d3-a456-426614174000"
}
```

or:

```json
{
  "schemaVersion": 1,
  "parts": [
    { "type": "text", "text": "Kết quả" },
    { "type": "data", "data": { "ok": true, "count": 2 } }
  ],
  "correlationId": "523e4567-e89b-12d3-a456-426614174000",
  "idempotencyKey": "623e4567-e89b-12d3-a456-426614174000"
}
```

Rules:

1. Exactly one shape is accepted. Mixed `text` + canonical fields is `422`
   with `invalid_send_input`; no precedence rule.
2. Validate/canonicalise before encryption and persistence. Map
   `MessageEnvelopeError.code` to the existing API error envelope without
   echoing content.
3. Membership, allowlist, idempotency unique constraint, recipient queue rows,
   TTL, lease, retry, ack and dead-letter behaviour do not change.
4. Allocate the message row identity/timestamp on the server first, pass
   that metadata to `normalizeSendMessageInput`, then encrypt
   `normalized.canonicalJson` and insert the row with that exact
   identity/timestamp in the send transaction; set
   `content_size_bytes = normalized.contentSizeBytes`,
   `content_format = 'canonical_v1'`, `content_schema_version = 1`, and the
   optional correlation/reply columns.
   Legacy shape remains stored as `legacy_text`: the historical legacy cap
   is 256 KiB while one canonical text part is capped at 64 KiB, so
   rewriting legacy input as one canonical part would reject valid
   existing clients (and long whitespace runs cannot be split into
   non-whitespace canonical parts losslessly). Dual-read projects legacy
   rows directly with exact `text`.
5. Response remains backward compatible and may add
   `schemaVersion: 1` / `contentFormat: 'canonical_v1'`.
6. MCP `send_message` gets the same optional canonical fields; its legacy
   `text` argument remains valid.

Duplicate idempotency behaviour is unchanged in this prototype: the existing
unique `(sender_agent_id, idempotency_key)` row wins. Detecting “same key,
different payload” needs a separate decision because a plaintext/canonical
hash column would leak message equality metadata.

## Claim/inbox integration

`QueueService.toInboxMessages` should decrypt once, then call
`decodeStoredMessageContent(message.contentFormat, plaintext, rowMetadata,
{ allowedExtensionKeys: registry })` and `projectClaimMessage(envelope)`.
Each message keeps all existing fields and adds:

```json
{
  "text": "Kết quả",
  "schemaVersion": 1,
  "messageId": "223e4567-e89b-12d3-a456-426614174000",
  "threadId": "323e4567-e89b-12d3-a456-426614174000",
  "senderAgentId": "423e4567-e89b-12d3-a456-426614174000",
  "createdAt": "2026-12-14T12:00:00.000Z",
  "parts": [
    { "type": "text", "text": "Kết quả" },
    { "type": "data", "data": { "ok": true } }
  ],
  "extensions": {},
  "correlationId": null,
  "replyToMessageId": null
}
```

Compatibility projection:

- Legacy row: `text` is byte-for-byte the original plaintext and `parts` has
  one text part.
- Canonical row: `text` joins text parts with LF; data-only messages project
  to `""`. Canonical clients must consume `parts`.
- Unknown stored format/schema/part must not poison a claim batch. Catch the
  typed decode error per message, return that entry with `text: ""`,
  `parts: []`, and `contentError: { code }` (no content), leaving lease/ack
  semantics intact so the recipient can ack or let retry/dead-letter policy
  run. This per-message branch still needs API/service tests in the real
  NestJS integration.
- Admin/list endpoints remain metadata-only. They may expose
  `contentFormat`, `contentSchemaVersion` and part count only if part count is
  stored as metadata; never expose parts/extensions there.

## Compatible migration design

Use expand → dual-read → canonical-write → contract. The first migration is
additive and does not rewrite encrypted rows:

```sql
ALTER TABLE messages
  ADD COLUMN content_format varchar(32) NOT NULL DEFAULT 'legacy_text',
  ADD COLUMN content_schema_version integer NULL,
  ADD COLUMN correlation_id uuid NULL,
  ADD COLUMN reply_to_message_id uuid NULL;

ALTER TABLE messages
  ADD CONSTRAINT chk_messages_content_format
    CHECK (content_format IN ('legacy_text', 'canonical_v1')),
  ADD CONSTRAINT chk_messages_content_schema_version
    CHECK (
      (content_format = 'legacy_text' AND content_schema_version IS NULL)
      OR (content_format = 'canonical_v1' AND content_schema_version = 1)
    );

CREATE INDEX idx_messages_correlation_id
  ON messages (correlation_id) WHERE correlation_id IS NOT NULL;
CREATE INDEX idx_messages_reply_to_message_id
  ON messages (reply_to_message_id) WHERE reply_to_message_id IS NOT NULL;
```

TypeORM entity fields mirror these columns. No plaintext, parts JSON,
extension JSON or provider payload column is added.

Rollout:

1. **Expand:** apply additive migration. Old code ignores new columns; all
   existing rows read as `legacy_text` by default.
2. **Dual-read:** deploy code that decodes both formats but still writes
   legacy text if a feature flag is off.
3. **Canonical-write:** canonical API input is stored as canonical v1;
   legacy API input remains `legacy_text` (see size-bound note above) and
   legacy claim projection keeps old clients working.
4. **Contract later:** only after retention has purged legacy rows and Gate 0
   evidence is accepted, consider removing the default/legacy decoder in a
   separate migration. M6 does not need this step.

Rollback:

- Before canonical-write: application rollback is safe; additive columns may
  stay.
- After canonical-write: old application code cannot interpret canonical
  ciphertext as legacy text. Stop canonical writes first, then either
  forward-fix, keep dual-read code, or wait for canonical rows to ack/expire
  and purge before rolling back. Do not run a down migration that drops the
  discriminator while canonical rows exist.
- Scratch-database migration test must prove up/down on legacy-only data and
  up with pre-existing rows defaulting to `legacy_text`.

## Required integration tests before merge/deploy

- Existing REST/MCP legacy send → claim → renew → ack unchanged.
- Canonical text+data send → claim preserves part order; duplicate
  idempotency key creates one message and one queue-entry set.
- Pre-migration legacy row claims with exact `text` and one text part.
- Unknown schema/part/extension and mixed send shapes return typed `422`
  before persistence.
- Unknown stored format in one claimed message does not fail other messages
  in the batch.
- Oversize part/envelope, deep data and extension bounds fail before
  encryption; no plaintext in DB columns, logs, audit or admin responses.
- Migration up/down on scratch PostgreSQL, including existing-row default and
  canonical-row rollback guard/operational procedure.
- Full lint/build/unit/e2e and CI on the branch.

## Implemented on this branch

- Additive TypeORM migration/entity fields with a down-migration guard
  that refuses to drop the discriminator while canonical rows exist.
- REST and MCP send share `MessagingService.sendMessageInput` /
  `sendToRecipientInput` and the shared normalize/validate/canonicalise
  code; claim/inbox dual-read legacy/canonical rows; admin inspect is metadata-only and redacted
  with per-message `contentError` isolation.
- PostgreSQL integration coverage in
  `apps/api/test/m6-canonical-messages.e2e-spec.ts`: canonical
  send/claim/duplicate, legacy + pre-M6-shaped row exact text, migration
  down guard and revert/reapply on legacy-only data.

## Unproven

- Full repository/CI results for the current branch head must be read from
  the handoff evidence for that head; do not infer them from this note.
- No deployment, merge, production data access or live Relay traffic was used.
- Extension registry contains `kanso.routing` (flat client-routing
  metadata, stored/forwarded without Relay interpreting it; semantic
  validation belongs to the client producer/consumer). Registering a new
  vendor namespace still needs Owner approval. ADR-0019 numeric bounds
  remain subject to final approval.
