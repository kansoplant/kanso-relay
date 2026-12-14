/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  canonicalJson,
  decodeStoredMessageContent,
  normalizeSendMessageInput,
  projectClaimMessage,
  validateMessageEnvelope,
} = require('../dist/index.js');

const KEY = '123e4567-e89b-12d3-a456-426614174000';

test('legacy text normalises to one canonical text part', () => {
  const normalized = normalizeSendMessageInput({
    text: 'Xin chào',
    idempotencyKey: KEY,
  });
  assert.deepEqual(normalized.envelope, {
    schemaVersion: 1,
    parts: [{ type: 'text', text: 'Xin chào' }],
  });
  assert.equal(normalized.contentFormat, 'canonical_v1');
  assert.equal(normalized.legacyText, 'Xin chào');
  assert.equal(
    normalized.canonicalJson,
    '{"parts":[{"text":"Xin chào","type":"text"}],"schemaVersion":1}',
  );
});

test('canonical text + data preserves order and projects legacy text', () => {
  const normalized = normalizeSendMessageInput({
    schemaVersion: 1,
    parts: [
      { type: 'text', text: 'Kết quả' },
      { type: 'data', data: { ok: true, count: 2 } },
      { type: 'text', text: 'Xong' },
    ],
    idempotencyKey: KEY,
  });
  const decoded = decodeStoredMessageContent(
    normalized.contentFormat,
    normalized.canonicalJson,
  );
  const projection = projectClaimMessage(decoded);
  assert.equal(projection.text, 'Kết quả\nXong');
  assert.deepEqual(projection.parts[1], {
    type: 'data',
    data: { count: 2, ok: true },
  });
});

test('existing legacy rows decode without rewriting stored plaintext', () => {
  const envelope = decodeStoredMessageContent('legacy_text', 'tin cũ');
  assert.deepEqual(projectClaimMessage(envelope).parts, [
    { type: 'text', text: 'tin cũ' },
  ]);
  assert.equal(projectClaimMessage(envelope).text, 'tin cũ');
});

test('mixed legacy/canonical send shapes fail predictably', () => {
  assert.throws(
    () =>
      normalizeSendMessageInput({
        text: 'x',
        schemaVersion: 1,
        parts: [{ type: 'text', text: 'y' }],
        idempotencyKey: KEY,
      }),
    (error) => error.code === 'invalid_send_input',
  );
});

test('unknown schema and part versions fail with typed codes', () => {
  assert.throws(
    () => validateMessageEnvelope({ schemaVersion: 2, parts: [] }),
    (error) => error.code === 'unknown_schema_version',
  );
  assert.throws(
    () =>
      validateMessageEnvelope({
        schemaVersion: 1,
        parts: [{ type: 'image', assetId: 'x' }],
      }),
    (error) => error.code === 'unknown_part_type',
  );
});

test('extensions fail closed unless registered and namespaced', () => {
  const envelope = {
    schemaVersion: 1,
    parts: [{ type: 'text', text: 'x' }],
    extensions: { 'vendor.trace': 'abc' },
  };
  assert.throws(
    () => validateMessageEnvelope(envelope),
    (error) => error.code === 'unknown_extension_key',
  );
  assert.deepEqual(
    validateMessageEnvelope(envelope, {
      allowedExtensionKeys: ['vendor.trace'],
    }).extensions,
    { 'vendor.trace': 'abc' },
  );
});

test('canonical JSON sorts keys and rejects non-JSON values', () => {
  assert.equal(canonicalJson({ b: 1, a: [true, null] }), '{"a":[true,null],"b":1}');
  assert.throws(
    () => canonicalJson({ value: undefined }),
    (error) => error.code === 'invalid_json_value',
  );
});

test('part and data bounds are enforced before persistence', () => {
  assert.throws(
    () =>
      validateMessageEnvelope({
        schemaVersion: 1,
        parts: Array.from({ length: 17 }, () => ({ type: 'text', text: 'x' })),
      }),
    (error) => error.code === 'too_many_parts',
  );
  let deep = { leaf: true };
  for (let i = 0; i < 9; i += 1) deep = { child: deep };
  assert.throws(
    () =>
      validateMessageEnvelope({
        schemaVersion: 1,
        parts: [{ type: 'data', data: deep }],
      }),
    (error) => error.code === 'data_too_deep',
  );
});
