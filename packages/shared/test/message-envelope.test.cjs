/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  MESSAGE_ENVELOPE_JSON_SCHEMA,
  MESSAGE_ENVELOPE_LIMITS,
  canonicalJson,
  decodeStoredMessageContent,
  normalizeSendMessageInput,
  projectClaimMessage,
  utf8ByteLength,
  validateMessageEnvelope,
} = require('../dist/index.js');

const KEY = '123e4567-e89b-12d3-a456-426614174000';
const METADATA = {
  messageId: '223e4567-e89b-12d3-a456-426614174000',
  threadId: '323e4567-e89b-12d3-a456-426614174000',
  senderAgentId: '423e4567-e89b-12d3-a456-426614174000',
  createdAt: '2026-12-14T12:00:00.000Z',
};

function envelope(overrides = {}) {
  return {
    schemaVersion: 1,
    ...METADATA,
    parts: [{ type: 'text', text: 'x' }],
    ...overrides,
  };
}

function assertCode(fn, code) {
  assert.throws(fn, (error) => error.code === code);
}

test('legacy text normalises with server metadata to one canonical text part', () => {
  const normalized = normalizeSendMessageInput(
    { text: 'Xin chào', idempotencyKey: KEY },
    METADATA,
  );
  assert.deepEqual(normalized.envelope, {
    schemaVersion: 1,
    ...METADATA,
    parts: [{ type: 'text', text: 'Xin chào' }],
  });
  assert.equal(normalized.contentFormat, 'canonical_v1');
  assert.equal(normalized.legacyText, 'Xin chào');
  assert.equal(normalized.contentSizeBytes, utf8ByteLength(normalized.canonicalJson));
});

test('canonical text + data preserves order, metadata and legacy projection', () => {
  const normalized = normalizeSendMessageInput(
    {
      schemaVersion: 1,
      parts: [
        { type: 'text', text: 'Kết quả' },
        { type: 'data', data: { ok: true, count: 2 } },
        { type: 'text', text: 'Xong' },
      ],
      correlationId: KEY,
      idempotencyKey: KEY,
    },
    METADATA,
  );
  const decoded = decodeStoredMessageContent(
    normalized.contentFormat,
    normalized.canonicalJson,
    METADATA,
  );
  const projection = projectClaimMessage(decoded);
  assert.equal(projection.messageId, METADATA.messageId);
  assert.equal(projection.threadId, METADATA.threadId);
  assert.equal(projection.senderAgentId, METADATA.senderAgentId);
  assert.equal(projection.createdAt, METADATA.createdAt);
  assert.equal(projection.correlationId, KEY);
  assert.equal(projection.text, 'Kết quả\nXong');
  assert.deepEqual(projection.parts[1], {
    type: 'data',
    data: { count: 2, ok: true },
  });
});

test('existing legacy rows decode with row metadata without rewriting plaintext', () => {
  const decoded = decodeStoredMessageContent('legacy_text', 'tin cũ', METADATA);
  assert.deepEqual(projectClaimMessage(decoded).parts, [
    { type: 'text', text: 'tin cũ' },
  ]);
  assert.equal(projectClaimMessage(decoded).text, 'tin cũ');
});

test('mixed shapes and client-supplied metadata fail predictably', () => {
  assertCode(
    () =>
      normalizeSendMessageInput(
        {
          text: 'x',
          schemaVersion: 1,
          parts: [{ type: 'text', text: 'y' }],
          idempotencyKey: KEY,
        },
        METADATA,
      ),
    'invalid_send_input',
  );
  assertCode(
    () =>
      normalizeSendMessageInput(
        { text: 'x', messageId: METADATA.messageId, idempotencyKey: KEY },
        METADATA,
      ),
    'invalid_send_input',
  );
});

test('metadata is required, fixed-format and must match the stored row', () => {
  const { messageId, ...missingMessageId } = envelope();
  assert.equal(messageId, METADATA.messageId);
  assertCode(() => validateMessageEnvelope(missingMessageId), 'invalid_envelope');
  assertCode(
    () => validateMessageEnvelope(envelope({ createdAt: '2026-12-14T12:00:00Z' })),
    'invalid_envelope',
  );
  assertCode(
    () => validateMessageEnvelope(envelope({ createdAt: '2026-02-30T12:00:00.000Z' })),
    'invalid_envelope',
  );
  assertCode(
    () => validateMessageEnvelope(envelope({ replyToMessageId: METADATA.messageId })),
    'invalid_envelope',
  );
  const normalized = normalizeSendMessageInput(
    { text: 'x', idempotencyKey: KEY },
    METADATA,
  );
  assertCode(
    () =>
      decodeStoredMessageContent('canonical_v1', normalized.canonicalJson, {
        ...METADATA,
        threadId: KEY,
      }),
    'envelope_metadata_mismatch',
  );
});

test('unknown schema and part versions fail with typed codes', () => {
  assertCode(
    () => validateMessageEnvelope(envelope({ schemaVersion: 2 })),
    'unknown_schema_version',
  );
  assertCode(
    () => validateMessageEnvelope(envelope({ parts: [{ type: 'video', assetId: 'x' }] })),
    'unknown_part_type',
  );
});

test('published JSON Schema matches the v1 envelope shape', () => {
  assert.equal(MESSAGE_ENVELOPE_JSON_SCHEMA.$id, 'urn:kanso-relay:message-envelope:1');
  assert.equal(MESSAGE_ENVELOPE_JSON_SCHEMA.additionalProperties, false);
  assert.deepEqual(MESSAGE_ENVELOPE_JSON_SCHEMA.required, [
    'schemaVersion',
    'messageId',
    'threadId',
    'senderAgentId',
    'createdAt',
    'parts',
  ]);
  assert.equal(MESSAGE_ENVELOPE_JSON_SCHEMA.properties.parts.maxItems, 16);
  assert.equal(MESSAGE_ENVELOPE_JSON_SCHEMA.properties.extensions.maxProperties, 16);
});

test('extensions fail closed, are namespaced, shallow and bounded', () => {
  const withExtension = envelope({ extensions: { 'vendor.trace': 'abc' } });
  assertCode(() => validateMessageEnvelope(withExtension), 'unknown_extension_key');
  assert.deepEqual(
    validateMessageEnvelope(withExtension, {
      allowedExtensionKeys: ['vendor.trace'],
    }).extensions,
    { 'vendor.trace': 'abc' },
  );
  assert.equal(
    validateMessageEnvelope(envelope({ extensions: {} })).extensions,
    undefined,
  );
  for (const key of ['Vendor.trace', 'vendor.', 'trace', 'vendor.trace.']) {
    assertCode(
      () =>
        validateMessageEnvelope(envelope({ extensions: { [key]: 'x' } }), {
          allowedExtensionKeys: [key],
        }),
      'invalid_extension_key',
    );
  }
  assert.deepEqual(
    validateMessageEnvelope(
      envelope({ extensions: { 'vendor.flags': { ok: true, count: 2 } } }),
      { allowedExtensionKeys: ['vendor.flags'] },
    ).extensions,
    { 'vendor.flags': { count: 2, ok: true } },
  );
  assertCode(
    () =>
      validateMessageEnvelope(
        envelope({ extensions: { 'vendor.flags': { nested: { ok: true } } } }),
        { allowedExtensionKeys: ['vendor.flags'] },
      ),
    'extension_too_deep',
  );
});

test('extension count, per-value and total bounds have exact boundaries', () => {
  const keys16 = Array.from({ length: 16 }, (_, i) => `vendor.k${i}`);
  const extensions16 = Object.fromEntries(keys16.map((key) => [key, true]));
  assert.equal(
    Object.keys(
      validateMessageEnvelope(envelope({ extensions: extensions16 }), {
        allowedExtensionKeys: keys16,
      }).extensions,
    ).length,
    16,
  );
  const keys17 = [...keys16, 'vendor.k16'];
  assertCode(
    () =>
      validateMessageEnvelope(
        envelope({ extensions: { ...extensions16, 'vendor.k16': true } }),
        { allowedExtensionKeys: keys17 },
      ),
    'too_many_extensions',
  );

  const exactValue = 'x'.repeat(MESSAGE_ENVELOPE_LIMITS.maxExtensionValueBytes - 2);
  assert.equal(
    validateMessageEnvelope(envelope({ extensions: { 'vendor.blob': exactValue } }), {
      allowedExtensionKeys: ['vendor.blob'],
    }).extensions['vendor.blob'],
    exactValue,
  );
  assertCode(
    () =>
      validateMessageEnvelope(
        envelope({ extensions: { 'vendor.blob': `${exactValue}x` } }),
        { allowedExtensionKeys: ['vendor.blob'] },
      ),
    'extension_too_large',
  );

  const totalKeys = Array.from({ length: 5 }, (_, i) => `vendor.t${i}`);
  const totalExtensions = Object.fromEntries(
    totalKeys.map((key) => [key, 'x'.repeat(1700)]),
  );
  assertCode(
    () =>
      validateMessageEnvelope(envelope({ extensions: totalExtensions }), {
        allowedExtensionKeys: totalKeys,
      }),
    'extensions_too_large',
  );
});

test('canonical JSON and UTF-8 length do not depend on TextEncoder', () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null] }), '{"a":[true,null],"b":1}');
  assert.equal(utf8ByteLength('aé€😀'), 1 + 2 + 3 + 4);
  assertCode(() => canonicalJson({ value: undefined }), 'invalid_json_value');
  assertCode(() => utf8ByteLength('\ud800'), 'invalid_json_value');
  assertCode(() => canonicalJson({ '\ud800': true }), 'invalid_json_value');
});

test('part count and part byte bounds have exact boundaries', () => {
  assert.equal(
    validateMessageEnvelope(
      envelope({
        parts: Array.from({ length: 16 }, () => ({ type: 'text', text: 'x' })),
      }),
    ).parts.length,
    16,
  );
  assertCode(
    () =>
      validateMessageEnvelope(
        envelope({
          parts: Array.from({ length: 17 }, () => ({ type: 'text', text: 'x' })),
        }),
      ),
    'too_many_parts',
  );

  const overhead = utf8ByteLength(canonicalJson({ type: 'text', text: '' }));
  const exactText = 'x'.repeat(MESSAGE_ENVELOPE_LIMITS.maxPartBytes - overhead);
  assert.equal(
    validateMessageEnvelope(envelope({ parts: [{ type: 'text', text: exactText }] }))
      .parts[0].text,
    exactText,
  );
  assertCode(
    () =>
      validateMessageEnvelope(
        envelope({ parts: [{ type: 'text', text: `${exactText}x` }] }),
      ),
    'part_too_large',
  );
});

test('data depth and node bounds have exact boundaries', () => {
  let depth8 = true;
  for (let i = 0; i < 7; i += 1) depth8 = [depth8];
  assert.doesNotThrow(() =>
    validateMessageEnvelope(envelope({ parts: [{ type: 'data', data: depth8 }] })),
  );
  assertCode(
    () =>
      validateMessageEnvelope(
        envelope({ parts: [{ type: 'data', data: [depth8] }] }),
      ),
    'data_too_deep',
  );

  const nodes4096 = Array.from({ length: 4095 }, () => 0);
  assert.doesNotThrow(() =>
    validateMessageEnvelope(envelope({ parts: [{ type: 'data', data: nodes4096 }] })),
  );
  assertCode(
    () =>
      validateMessageEnvelope(
        envelope({ parts: [{ type: 'data', data: [...nodes4096, 0] }] }),
      ),
    'data_too_large',
  );
});

test('total envelope cap binds even when every part is individually valid', () => {
  const part = { type: 'text', text: 'x'.repeat(60 * 1024) };
  assertCode(
    () => validateMessageEnvelope(envelope({ parts: [part, part, part, part, part] })),
    'envelope_too_large',
  );
});

test('deployment limits may tighten but never loosen canonical bounds', () => {
  assertCode(
    () =>
      validateMessageEnvelope(envelope(), {
        limits: { maxParts: MESSAGE_ENVELOPE_LIMITS.maxParts + 1 },
      }),
    'invalid_limit',
  );
  assertCode(
    () =>
      validateMessageEnvelope(
        envelope({
          parts: [
            { type: 'text', text: 'x' },
            { type: 'text', text: 'y' },
          ],
        }),
        { limits: { maxParts: 1 } },
      ),
    'too_many_parts',
  );
});

test('JSON Schema fixtures execute under a draft 2020-12 validator', () => {
  const Ajv2020 = require('ajv/dist/2020');
  const addFormats = require('ajv-formats');
  const fixtures = require('./fixtures/message-envelope-schema-fixtures.json');
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  const validate = ajv.compile(MESSAGE_ENVELOPE_JSON_SCHEMA);
  assert.ok(fixtures.length >= 10);
  for (const fixture of fixtures) {
    assert.equal(
      validate(fixture.envelope),
      fixture.valid,
      `${fixture.name}: ${JSON.stringify(validate.errors)}`,
    );
    if (fixture.valid) {
      // Schema-valid stored envelopes must also pass runtime validation
      // (with the fixture's registered extension keys) unchanged.
      assert.deepEqual(
        validateMessageEnvelope(fixture.envelope, {
          allowedExtensionKeys: fixture.allowedExtensionKeys ?? [],
        }),
        fixture.envelope,
        fixture.name,
      );
    }
  }
});

test('UUID casing: input normalises to lowercase, stored form is lowercase-only', () => {
  const upper = envelope({
    messageId: METADATA.messageId.toUpperCase(),
    correlationId: KEY.toUpperCase(),
  });
  const validated = validateMessageEnvelope(upper);
  assert.equal(validated.messageId, METADATA.messageId);
  assert.equal(validated.correlationId, KEY);
  // Non-canonical stored bytes (uppercase UUID / unsorted keys) are rejected
  // on decode even though the same values are accepted as input.
  assertCode(
    () =>
      decodeStoredMessageContent(
        'canonical_v1',
        JSON.stringify(upper),
        METADATA,
      ),
    'invalid_stored_envelope',
  );
  const normalized = normalizeSendMessageInput(
    { text: 'x', idempotencyKey: KEY.toUpperCase() },
    { ...METADATA, messageId: METADATA.messageId.toUpperCase() },
  );
  assert.equal(normalized.envelope.messageId, METADATA.messageId);
  assert.equal(
    decodeStoredMessageContent('canonical_v1', normalized.canonicalJson, METADATA)
      .messageId,
    METADATA.messageId,
  );
});

test('metadata bound excludes extensions; extensions bounded separately', () => {
  // ~6.8 KiB of extensions: over the 4 KiB metadata cap, under the 8 KiB
  // extensions cap. Passes only because metadata excludes extensions
  // (Owner decision 2026-12-14); total envelope cap still applies.
  const keys = Array.from({ length: 4 }, (_, i) => `vendor.m${i}`);
  const extensions = Object.fromEntries(keys.map((key) => [key, 'x'.repeat(1700)]));
  assert.ok(utf8ByteLength(canonicalJson(extensions)) > MESSAGE_ENVELOPE_LIMITS.maxMetadataBytes);
  assert.doesNotThrow(() =>
    validateMessageEnvelope(envelope({ extensions }), {
      allowedExtensionKeys: keys,
    }),
  );
});

test('extension registry contains kanso.routing and duplicates are rejected', () => {
  const { MESSAGE_ENVELOPE_EXTENSION_REGISTRY } = require('../dist/index.js');
  assert.deepEqual([...MESSAGE_ENVELOPE_EXTENSION_REGISTRY], ['kanso.routing']);
  assert.deepEqual(
    validateMessageEnvelope(
      envelope({
        extensions: {
          'kanso.routing': {
            origin_chat_id: '86467075-b863-4a31-bacf-cd8bd4fa1603',
            task_id: 'test-case-1',
            report_kind: 'result',
          },
        },
      }),
      { allowedExtensionKeys: MESSAGE_ENVELOPE_EXTENSION_REGISTRY },
    ).extensions,
    {
      'kanso.routing': {
        origin_chat_id: '86467075-b863-4a31-bacf-cd8bd4fa1603',
        report_kind: 'result',
        task_id: 'test-case-1',
      },
    },
  );
  assertCode(
    () =>
      validateMessageEnvelope(envelope({ extensions: { 'vendor.trace': 'x' } }), {
        allowedExtensionKeys: ['vendor.trace', 'vendor.trace'],
      }),
    'invalid_extension_key',
  );
});


test('file and image asset parts are bounded to ten per message', () => {
  const asset = {
    type: 'image', assetId: KEY, filename: 'a.png', mimeType: 'image/png',
    sizeBytes: 123, sha256: 'a'.repeat(64), width: 10, height: 20,
  };
  assert.deepEqual(validateMessageEnvelope(envelope({ parts: [asset] })).parts, [asset]);
  assertCode(
    () => validateMessageEnvelope(envelope({ parts: Array.from({ length: 11 }, () => asset) })),
    'too_many_assets',
  );
});

test('human sender envelope carries principal, never a fake agent id', () => {
  const humanMetadata = {
    ...METADATA,
    senderAgentId: null,
    senderPrincipalKind: 'human',
    senderHumanUserId: 'user-sim-1',
  };
  const normalized = normalizeSendMessageInput(
    {
      schemaVersion: 1,
      parts: [{ type: 'text', text: 'hello agent' }],
      idempotencyKey: KEY,
    },
    humanMetadata,
  );
  assert.equal(normalized.envelope.senderAgentId, null);
  assert.equal(normalized.envelope.senderPrincipalKind, 'human');
  const decoded = decodeStoredMessageContent(
    'canonical_v1', normalized.canonicalJson, humanMetadata);
  assert.equal(decoded.senderHumanUserId, 'user-sim-1');
  const projection = projectClaimMessage(decoded);
  assert.equal(projection.senderAgentId, null);
  assert.equal(projection.senderPrincipalKind, 'human');
  assert.equal(projection.text, 'hello agent');
  // Mismatched row metadata (agent row, human envelope) is rejected.
  assertCode(
    () => decodeStoredMessageContent(
      'canonical_v1', normalized.canonicalJson, METADATA),
    'envelope_metadata_mismatch',
  );
  // Human kind with an agent id, or without a user id, is invalid.
  assertCode(
    () => validateMessageEnvelope(envelope({
      senderPrincipalKind: 'human', senderHumanUserId: 'user-sim-1',
    })),
    'invalid_envelope',
  );
  assertCode(
    () => validateMessageEnvelope(envelope({
      senderAgentId: null, senderPrincipalKind: 'human',
    })),
    'invalid_envelope',
  );
  // Agent envelopes keep the legacy shape exactly (no principal fields).
  const agent = validateMessageEnvelope(envelope());
  assert.equal(agent.senderPrincipalKind, undefined);
  assert.equal(agent.senderHumanUserId, undefined);
});
