/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  DECISION_ERROR_CODES,
  canonicalJson,
  decisionArtifactGuaranteeUntil,
  decisionPartsOf,
  decisionRetryWindowEnd,
  decisionTerminalErrorCode,
  decodeStoredMessageContent,
  normalizeSendMessageInput,
  projectClaimMessage,
  validateMessageEnvelope,
} = require('../dist/index.js');

const CREATED = '2026-12-28T00:00:00.000Z';
const DAY = 24 * 3600 * 1000;
const DECISION_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const AGENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const META = {
  messageId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  threadId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  senderAgentId: AGENT_ID,
  createdAt: CREATED,
};

function request(overrides = {}) {
  return {
    kind: 'decision_request',
    schema_version: 1,
    decision_id: DECISION_ID,
    question: 'Approve the plan?',
    context: 'Simulated context.',
    options: [
      { id: 'A', label: 'Approve', description: 'Go ahead' },
      { id: 'B', label: 'Reject' },
    ],
    deciders: [
      { kind: 'human', id: 'user-1', display_name: 'User One' },
      { kind: 'agent', id: AGENT_ID },
    ],
    expires_at: '2027-01-04T00:00:00.000Z',
    correlation_id: 'simulated-correlation',
    ...overrides,
  };
}

function response(overrides = {}) {
  return {
    kind: 'decision_response',
    schema_version: 1,
    decision_id: DECISION_ID,
    option_id: 'A',
    resolved_by: { kind: 'human', id: 'user-1' },
    resolved_at: '2026-12-28T01:00:00.000Z',
    ...overrides,
  };
}

function sendParts(parts) {
  return normalizeSendMessageInput(
    {
      schemaVersion: 1,
      parts,
      idempotencyKey: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    },
    META,
  );
}

function cardParts(data = request()) {
  return [
    { type: 'text', text: 'Approve the plan? A. Approve B. Reject' },
    { type: 'data', data },
  ];
}

function expectCode(fn, code) {
  assert.throws(fn, (err) => err && err.code === code);
}

test('valid decision_request normalizes through the canonical send gate', () => {
  const normalized = sendParts(cardParts(request({
    decision_id: DECISION_ID.toUpperCase(),
    expires_at: '2027-01-04T07:00:00+07:00',
  })));
  const found = decisionPartsOf(normalized.envelope.parts);
  assert.equal(found.request.decision_id, DECISION_ID);
  assert.equal(found.request.expires_at, '2027-01-04T00:00:00.000Z');
  assert.deepEqual(found.request.options.map((o) => o.id), ['A', 'B']);
  assert.equal(found.response, undefined);
});

test('client decision_response is forbidden on send normalization', () => {
  expectCode(
    () => sendParts(cardParts(response())),
    'decision_response_forbidden',
  );
  // Even an otherwise invalid response is forbidden first: clients may
  // never author the official answer, whatever shape they send.
  expectCode(
    () => sendParts(cardParts(response({ schema_version: 99 }))),
    'decision_response_forbidden',
  );
});

test('stored server response decodes and projects, but cannot be resent', () => {
  const envelope = validateMessageEnvelope(
    { schemaVersion: 1, ...META, parts: cardParts(response()) },
    { allowDecisionResponse: true },
  );
  const decoded = decodeStoredMessageContent(
    'canonical_v1',
    canonicalJson(envelope),
    META,
  );
  assert.equal(decisionPartsOf(decoded.parts).response.option_id, 'A');
  const projection = projectClaimMessage(decoded);
  assert.equal(decisionPartsOf(projection.parts).response.option_id, 'A');
  expectCode(
    () => sendParts(projection.parts),
    'decision_response_forbidden',
  );
});

test('unknown decision schema is a stable unsupported-schema error', () => {
  expectCode(
    () => sendParts(cardParts(request({ schema_version: 2 }))),
    'decision_schema_unsupported',
  );
  expectCode(
    () => validateMessageEnvelope(
      {
        schemaVersion: 1,
        ...META,
        parts: cardParts(response({ schema_version: '1' })),
      },
      { allowDecisionResponse: true },
    ),
    'decision_schema_unsupported',
  );
});

test('at most one decision part; request and response cannot mix', () => {
  expectCode(
    () => sendParts([
      ...cardParts(),
      { type: 'data', data: request() },
    ]),
    'decision_validation_failed',
  );
  expectCode(
    () => validateMessageEnvelope(
      {
        schemaVersion: 1,
        ...META,
        parts: [
          ...cardParts(),
          { type: 'data', data: response() },
        ],
      },
      { allowDecisionResponse: true },
    ),
    'decision_validation_failed',
  );
});

test('option and decider cardinality, uniqueness and identifier rules', () => {
  const invalid = [
    request({ options: [{ id: 'A', label: 'Only' }] }),
    request({
      options: Array.from({ length: 9 }, (_, i) => ({
        id: `O${i}`,
        label: `Option ${i}`,
      })),
    }),
    request({
      options: [
        { id: 'A', label: 'One' },
        { id: 'A', label: 'Duplicate' },
      ],
    }),
    request({
      options: [
        { id: 'bad id', label: 'One' },
        { id: 'B', label: 'Two' },
      ],
    }),
    request({ deciders: [] }),
    request({
      deciders: Array.from({ length: 17 }, (_, i) => ({
        kind: 'human',
        id: `user-${i}`,
      })),
    }),
    request({
      deciders: [
        { kind: 'human', id: 'user-1' },
        { kind: 'human', id: 'user-1' },
      ],
    }),
    request({ deciders: [{ kind: 'agent', id: 'not-a-uuid' }] }),
    request({ deciders: [{ kind: 'robot', id: 'user-1' }] }),
  ];
  for (const data of invalid) {
    expectCode(
      () => sendParts(cardParts(data)),
      'decision_validation_failed',
    );
  }
  // Option ids are case-sensitive: A and a are distinct options.
  const normalized = sendParts(cardParts(request({
    options: [
      { id: 'A', label: 'Upper' },
      { id: 'a', label: 'Lower' },
    ],
  })));
  assert.deepEqual(
    decisionPartsOf(normalized.envelope.parts).request.options.map((o) => o.id),
    ['A', 'a'],
  );
});

test('expiry is required, future, and at most 30 days after creation', () => {
  const missing = request();
  delete missing.expires_at;
  for (const data of [
    missing,
    request({ expires_at: CREATED }),
    request({ expires_at: '2026-12-27T23:59:59.000Z' }),
    request({
      expires_at: new Date(Date.parse(CREATED) + 30 * DAY + 1).toISOString(),
    }),
    request({ expires_at: 'not-a-date' }),
  ]) {
    expectCode(
      () => sendParts(cardParts(data)),
      'decision_validation_failed',
    );
  }
  const atMax = sendParts(cardParts(request({
    expires_at: new Date(Date.parse(CREATED) + 30 * DAY).toISOString(),
  })));
  assert.equal(
    decisionPartsOf(atMax.envelope.parts).request.expires_at,
    '2027-01-27T00:00:00.000Z',
  );
});

test('text fallback and content limits are enforced', () => {
  expectCode(
    () => sendParts([{ type: 'data', data: request() }]),
    'decision_validation_failed',
  );
  // A whitespace-only fallback is rejected by the envelope text rule
  // before the decision gate; either way no card can be sent.
  assert.throws(
    () => sendParts([
      { type: 'text', text: '   ' },
      { type: 'data', data: request() },
    ]),
    (err) => err && typeof err.code === 'string',
  );
  for (const data of [
    request({ question: 'q'.repeat(2001) }),
    request({ context: 'c'.repeat(4001) }),
    request({
      options: [
        { id: 'A', label: 'l'.repeat(121) },
        { id: 'B', label: 'Two' },
      ],
    }),
    request({
      options: [
        { id: 'A', label: 'One', description: 'd'.repeat(501) },
        { id: 'B', label: 'Two' },
      ],
    }),
    request({ unexpected: true }),
  ]) {
    expectCode(
      () => sendParts(cardParts(data)),
      'decision_validation_failed',
    );
  }
});

test('other data kinds pass untouched and never become cards', () => {
  const legacy = {
    kind: 'legacy_experiment',
    schema_version: 99,
    decision_id: DECISION_ID,
    option_id: 'A',
  };
  const normalized = sendParts([
    { type: 'text', text: 'Legacy payload' },
    { type: 'data', data: legacy },
  ]);
  assert.deepEqual(normalized.envelope.parts[1].data, legacy);
  assert.deepEqual(decisionPartsOf(normalized.envelope.parts), {});
});

test('retention guarantee and retry-window calculations', () => {
  const created = new Date(CREATED);
  const expires = new Date(created.getTime() + 7 * DAY);
  assert.equal(
    decisionArtifactGuaranteeUntil(created, expires).toISOString(),
    new Date(created.getTime() + 90 * DAY).toISOString(),
  );
  const lateTerminal = new Date(created.getTime() + 89 * DAY);
  assert.equal(
    decisionArtifactGuaranteeUntil(created, expires, lateTerminal)
      .toISOString(),
    new Date(lateTerminal.getTime() + 7 * DAY).toISOString(),
  );
  assert.equal(
    decisionRetryWindowEnd(expires, new Date(created.getTime() + DAY))
      .toISOString(),
    new Date(expires.getTime() + 7 * DAY).toISOString(),
  );
  assert.equal(
    decisionRetryWindowEnd(expires, lateTerminal).toISOString(),
    new Date(lateTerminal.getTime() + 7 * DAY).toISOString(),
  );
});

test('stable error-code catalogue and terminal mapping', () => {
  assert.deepEqual([...DECISION_ERROR_CODES], [
    'decision_not_found',
    'decision_forbidden',
    'decision_already_resolved',
    'decision_expired',
    'decision_cancelled',
    'decision_option_invalid',
    'decision_idempotency_conflict',
    'decision_response_forbidden',
    'decision_schema_unsupported',
    'decision_validation_failed',
  ]);
  assert.equal(decisionTerminalErrorCode('resolved'), 'decision_already_resolved');
  assert.equal(decisionTerminalErrorCode('expired'), 'decision_expired');
  assert.equal(decisionTerminalErrorCode('cancelled'), 'decision_cancelled');
});
