/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fixtures = require('./fixtures/local-node-contract-fixtures.json');
const {
  ACTOR_CAPABILITIES,
  ACTOR_KINDS,
  DELIVERY_ACTIONS,
  DELIVERY_CAPABILITY_VERSION,
  DELIVERY_ERROR_CODES,
  DISPOSITION_FACTS,
  EVIDENCE_KINDS,
  EVIDENCE_STATES,
  ID_MINTERS,
  LEGACY_FIELD_ALIASES,
  LOCAL_NODE_CONTRACT_JSON_SCHEMA,
  NON_ALIAS_FIELD_NAMES,
  POOL_LEASE_OWNERSHIPS,
  POOL_LEASE_SCOPES,
  POOL_LEASE_VERDICTS,
  PRESENCE_LEVELS,
  QUEUE_LIFECYCLES,
  ROUTE_KINDS,
  ROUTE_MODES,
  SIDE_EFFECTS,
  TERMINAL_QUEUE_LIFECYCLES,
  actorMayPerform,
  decidePoolLeaseLifecycle,
  evaluatePoolLeaseVerdict,
  parseAttemptDigestBinding,
  parseDeliveryOwnerBinding,
  parsePoolLeaseCheckRequest,
  parsePoolLeaseCheckResult,
  parsePoolLeaseHandoverReceipt,
  parsePoolLeaseStopReceipt,
  parseReceiptBinding,
  parseRegistrationBinding,
  receiptBindingMismatches,
} = require('../dist/index.js');

const PARSERS = {
  deliveryOwnerBinding: parseDeliveryOwnerBinding,
  attemptDigestBinding: parseAttemptDigestBinding,
  registrationBinding: parseRegistrationBinding,
  receiptBinding: parseReceiptBinding,
  poolLeaseCheckRequest: parsePoolLeaseCheckRequest,
  poolLeaseCheckResult: parsePoolLeaseCheckResult,
  poolLeaseStopReceipt: parsePoolLeaseStopReceipt,
  poolLeaseHandoverReceipt: parsePoolLeaseHandoverReceipt,
};

function mutated(valid, invalidCase) {
  if (invalidCase.value) return invalidCase.value;
  const copy = { ...valid, ...(invalidCase.patch ?? {}) };
  for (const key of invalidCase.remove ?? []) delete copy[key];
  return copy;
}

test('R6: valid fixtures pass pure validators unchanged', () => {
  for (const [name, parse] of Object.entries(PARSERS)) {
    const valid = fixtures[name].valid;
    for (const value of Array.isArray(valid) ? valid : [valid]) {
      assert.deepEqual(parse(structuredClone(value)), value, name);
    }
  }
});

test('R6: invalid fixtures fail pure validators with a field code', () => {
  for (const [name, parse] of Object.entries(PARSERS)) {
    const { valid, invalid } = fixtures[name];
    for (const invalidCase of invalid) {
      const value = mutated(Array.isArray(valid) ? valid[0] : valid, invalidCase);
      assert.throws(
        () => parse(value),
        (error) =>
          error.code === 'contract_invalid' &&
          typeof error.field === 'string' &&
          error.field.length > 0,
        `${name}: ${invalidCase.name}`,
      );
    }
  }
});

test('R6: JSON Schema agrees with validators on the fixture corpus', () => {
  const Ajv2020 = require('ajv/dist/2020');
  const addFormats = require('ajv-formats');
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  const validate = ajv.compile(LOCAL_NODE_CONTRACT_JSON_SCHEMA);
  for (const name of Object.keys(PARSERS)) {
    const { valid, invalid } = fixtures[name];
    for (const value of Array.isArray(valid) ? valid : [valid]) {
      assert.equal(validate(structuredClone(value)), true, `${name} valid`);
    }
    for (const invalidCase of invalid) {
      const value = mutated(Array.isArray(valid) ? valid[0] : valid, invalidCase);
      assert.equal(
        validate(value),
        false,
        `${name}: ${invalidCase.name} must fail schema`,
      );
    }
  }
});

test('R1: every binding ID has exactly one declared minter', () => {
  assert.equal(DELIVERY_CAPABILITY_VERSION, 1);
  for (const [id, minter] of Object.entries(ID_MINTERS)) {
    assert.ok(['server', 'node'].includes(minter), id);
  }
  // Producer-minted IDs are the retry keys; server IDs are never node-made.
  assert.equal(ID_MINTERS.commandId, 'node');
  assert.equal(ID_MINTERS.evidenceId, 'node');
  assert.equal(ID_MINTERS.admissionId, 'server');
  assert.equal(ID_MINTERS.claimLeaseId, 'server');
});

test('R2: three axes stay separate vocabularies', () => {
  assert.deepEqual([...QUEUE_LIFECYCLES], [
    'pending', 'claimed', 'acked', 'dead_letter', 'expired',
  ]);
  assert.ok(EVIDENCE_STATES.includes('in_doubt'));
  assert.ok(EVIDENCE_STATES.includes('unknown_legacy'));
  assert.ok(!EVIDENCE_STATES.includes('acked'));
  assert.ok(!QUEUE_LIFECYCLES.includes('accepted_to_session'));
  for (const terminal of TERMINAL_QUEUE_LIFECYCLES) {
    assert.ok(QUEUE_LIFECYCLES.includes(terminal));
  }
  assert.ok(DISPOSITION_FACTS.includes('quarantined'));
  assert.deepEqual([...PRESENCE_LEVELS], ['node_reachable', 'session_live', 'ready']);
  assert.ok(EVIDENCE_KINDS.includes('reconcile_fact'));
  assert.deepEqual([...SIDE_EFFECTS], ['none', 'accepted', 'unknown']);
  assert.deepEqual([...ROUTE_KINDS], ['app_server', 'queue']);
  assert.deepEqual([...ROUTE_MODES], ['legacy', 'admission_required']);
  assert.equal(new Set(DELIVERY_ERROR_CODES).size, DELIVERY_ERROR_CODES.length);
});

test('R3: receipt mismatches are reported field by field, purely', () => {
  const binding = parseDeliveryOwnerBinding(
    structuredClone(fixtures.deliveryOwnerBinding.valid),
  );
  const receipt = parseReceiptBinding(
    structuredClone(fixtures.receiptBinding.valid),
  );
  assert.deepEqual(receiptBindingMismatches(binding, receipt), []);
  const drifted = {
    ...receipt,
    registrationGeneration: 9,
    sessionGeneration: 4,
    commandId: 'cmd-other',
    accountHomeIdentity: 'home-other-identity',
  };
  assert.deepEqual(receiptBindingMismatches(binding, drifted), [
    'registrationGeneration',
    'sessionGeneration',
    'commandId',
    'accountHomeIdentity',
  ]);
});

test('R4: actor matrix keeps attestation, ACK and operator powers apart', () => {
  assert.deepEqual(Object.keys(ACTOR_CAPABILITIES).sort(), [...DELIVERY_ACTIONS].sort());
  for (const actors of Object.values(ACTOR_CAPABILITIES)) {
    for (const actor of actors) assert.ok(ACTOR_KINDS.includes(actor));
  }
  assert.equal(actorMayPerform('node', 'request_admission'), true);
  assert.equal(actorMayPerform('node', 'submit_evidence'), true);
  assert.equal(actorMayPerform('node', 'ack'), false);
  assert.equal(actorMayPerform('agent', 'ack'), true);
  assert.equal(actorMayPerform('agent', 'request_admission'), false);
  assert.equal(actorMayPerform('observer', 'reconcile'), false);
  assert.equal(actorMayPerform('observer', 'read_holds'), true);
  assert.equal(actorMayPerform('operator', 'redeliver'), true);
  assert.equal(actorMayPerform('owner', 'redeliver'), true);
});

test('C1: generations and home identities are distinct, never aliases', () => {
  const binding = parseDeliveryOwnerBinding(
    structuredClone(fixtures.deliveryOwnerBinding.valid),
  );
  // Distinct counters with distinct fixture values, bound side by side.
  assert.equal(binding.registrationGeneration, 2);
  assert.equal(binding.sessionGeneration, 3);
  assert.equal(binding.accountHomeIdentity, 'home-fixture-identity-01');
  assert.ok(!('homeIdentityLocal' in binding));
  assert.ok(!('homeRef' in binding));
  const registration = parseRegistrationBinding(
    structuredClone(fixtures.registrationBinding.valid),
  );
  assert.equal(registration.registrationGeneration, 2);
  assert.ok(!('sessionGeneration' in registration));
  assert.equal(registration.homeIdentityLocal, 'home-local-fixture-01');
  assert.equal(registration.accountHomeIdentity, 'home-fixture-identity-01');
  assert.notEqual(
    registration.homeIdentityLocal,
    registration.accountHomeIdentity,
  );
  for (const name of NON_ALIAS_FIELD_NAMES) {
    assert.ok(!(name in LEGACY_FIELD_ALIASES), name);
  }
  assert.equal(LEGACY_FIELD_ALIASES.homeBareName, 'homeRef');
  assert.ok(DELIVERY_ERROR_CODES.includes('stale_registration_generation'));
  assert.ok(DELIVERY_ERROR_CODES.includes('stale_session_generation'));
  assert.ok(!DELIVERY_ERROR_CODES.includes('stale_generation'));
});

test('C2: Pool ok must bind current ownership and fencing', () => {
  const request = parsePoolLeaseCheckRequest(
    structuredClone(fixtures.poolLeaseCheckRequest.valid),
  );
  const now = 1_800_000_000_000;
  const ok = {
    ...structuredClone(fixtures.poolLeaseCheckResult.valid[0]),
    expiresAtMs: now + 60_000,
  };
  assert.equal(evaluatePoolLeaseVerdict(ok, request, now, 5_000), 'ok');
  // Superseded fencing or a different lease than the current one: stale.
  assert.equal(
    evaluatePoolLeaseVerdict({ ...ok, fencingEpoch: 6 }, request, now, 5_000),
    'stale',
  );
  assert.equal(
    evaluatePoolLeaseVerdict(
      { ...ok, poolLeaseRef: 'pool-lease-other' }, request, now, 5_000,
    ),
    'stale',
  );
  // Wrong ownership/scope/generation/recipient/registration: unknown.
  for (const patch of [
    { ownership: 'external_owned' },
    { leaseScope: 'inject_only' },
    { registrationGeneration: 9 },
    { sessionGeneration: 9 },
    { recipientId: '99999999-9999-4999-8999-999999999999' },
    { registrationId: '99999999-9999-4999-8999-999999999999' },
    { homeRef: '.codex-1' },
    { poolLeaseRef: '' },
    { fencingEpoch: 0 },
  ]) {
    assert.equal(
      evaluatePoolLeaseVerdict({ ...ok, ...patch }, request, now, 5_000),
      'unknown',
      JSON.stringify(patch),
    );
  }
  assert.equal(
    evaluatePoolLeaseVerdict({ ...ok, expiresAtMs: now + 1_000 }, request, now, 5_000),
    'stale',
  );
  // A recheck that names no current lease can never verdict ok, even
  // if a caller bypasses the parser.
  const blindRecheck = {
    ...request,
    expectedPoolLeaseRef: null,
    expectedFencingEpoch: null,
  };
  assert.equal(evaluatePoolLeaseVerdict(ok, blindRecheck, now, 5_000), 'unknown');
  // pre_intent with no lease yet only establishes candidate ownership.
  const preIntent = { ...blindRecheck, purpose: 'pre_intent' };
  assert.equal(evaluatePoolLeaseVerdict(ok, preIntent, now, 5_000), 'ok');
  const denied = parsePoolLeaseCheckResult(
    structuredClone(fixtures.poolLeaseCheckResult.valid[1]),
  );
  assert.equal(evaluatePoolLeaseVerdict(denied, request, now, 5_000), 'denied');
  assert.deepEqual([...POOL_LEASE_VERDICTS], ['ok', 'denied', 'unknown', 'stale']);
  assert.deepEqual([...POOL_LEASE_SCOPES], ['inject_only', 'session_processing']);
  assert.deepEqual([...POOL_LEASE_OWNERSHIPS], ['sidecar_owned', 'external_owned']);
});

test('R6 case 1: sidecar_owned session lease renews past settled/ACK', () => {
  const base = {
    ownership: 'sidecar_owned',
    leaseScope: 'session_processing',
    poolLeaseRef: 'pool-lease-fixture-01',
    fencingEpoch: 7,
    sessionActive: true,
    attemptSettled: true,
    attemptAcked: true,
    stopReceipt: null,
    handoverReceipt: null,
  };
  // Settled + ACKed attempt, session still running: sidecar renews.
  assert.deepEqual(decidePoolLeaseLifecycle(base), {
    action: 'renew',
    actor: 'sidecar',
    reasonCode: 'session_active_renew_duty',
  });
  // Session inactive but no receipt: hold, never blind-release.
  assert.equal(
    decidePoolLeaseLifecycle({ ...base, sessionActive: false }).action,
    'hold_for_receipt',
  );
  // Matching stop receipt from the sidecar: sidecar releases.
  const stop = parsePoolLeaseStopReceipt(
    structuredClone(fixtures.poolLeaseStopReceipt.valid),
  );
  assert.deepEqual(
    decidePoolLeaseLifecycle({ ...base, sessionActive: false, stopReceipt: stop }),
    { action: 'release', actor: 'sidecar', reasonCode: 'session_stopped_receipt' },
  );
  // Stop receipt claiming the session stopped while it is active: hold.
  assert.equal(
    decidePoolLeaseLifecycle({ ...base, stopReceipt: stop }).action,
    'hold_for_receipt',
  );
  // Handover to an external owner moves renew duty off the sidecar.
  const handover = {
    poolLeaseRef: 'pool-lease-fixture-01',
    fromOwnership: 'sidecar_owned',
    toOwnership: 'external_owned',
    previousFencingEpoch: 7,
    newFencingEpoch: 8,
    handedOverAtMs: 1_800_000_000_000,
    receiptRef: 'handover-receipt-fixture-02',
  };
  assert.equal(
    decidePoolLeaseLifecycle({ ...base, handoverReceipt: handover }).action,
    'observe_only',
  );
});

test('R6 case 2: external_owned session lease is observe-only for sidecar', () => {
  const base = {
    ownership: 'external_owned',
    leaseScope: 'session_processing',
    poolLeaseRef: 'pool-lease-fixture-01',
    fencingEpoch: 7,
    sessionActive: true,
    attemptSettled: true,
    attemptAcked: true,
    stopReceipt: null,
    handoverReceipt: null,
  };
  // Settled + ACKed, session active: external owner renews, not sidecar.
  assert.deepEqual(decidePoolLeaseLifecycle(base), {
    action: 'observe_only',
    actor: 'sidecar',
    responsibleActor: 'external_owner',
    reasonCode: 'session_active_renew_duty',
  });
  // Inactive without a receipt: hold; sidecar must not release it.
  assert.equal(
    decidePoolLeaseLifecycle({ ...base, sessionActive: false }).action,
    'hold_for_receipt',
  );
  // External owner's stop receipt: release is the external owner's act.
  const stop = {
    ...structuredClone(fixtures.poolLeaseStopReceipt.valid),
    stoppedBy: 'external_owner',
  };
  assert.deepEqual(
    decidePoolLeaseLifecycle({ ...base, sessionActive: false, stopReceipt: stop }),
    {
      action: 'observe_only',
      actor: 'sidecar',
      responsibleActor: 'external_owner',
      reasonCode: 'session_stopped_receipt',
    },
  );
  // Valid handover to the sidecar (fencing increases): sidecar renews.
  const handover = parsePoolLeaseHandoverReceipt(
    structuredClone(fixtures.poolLeaseHandoverReceipt.valid),
  );
  assert.deepEqual(
    decidePoolLeaseLifecycle({ ...base, handoverReceipt: handover }),
    {
      action: 'renew',
      actor: 'sidecar',
      reasonCode: 'handover_transferred_renew_duty',
    },
  );
  // Handover without a fencing increase, or from the wrong owner: hold.
  for (const bad of [
    { ...handover, newFencingEpoch: 7 },
    { ...handover, fromOwnership: 'sidecar_owned', toOwnership: 'external_owned' },
    { ...handover, poolLeaseRef: 'pool-lease-other' },
  ]) {
    assert.equal(
      decidePoolLeaseLifecycle({ ...base, handoverReceipt: bad }).action,
      'hold_for_receipt',
    );
  }
  // Handover of a settled inject_only lease releases, never renews.
  assert.equal(
    decidePoolLeaseLifecycle({
      ...base,
      leaseScope: 'inject_only',
      handoverReceipt: handover,
    }).action,
    'release',
  );
  // inject_only still ends with the attempt, unlike session leases.
  assert.deepEqual(
    decidePoolLeaseLifecycle({ ...base, leaseScope: 'inject_only' }),
    {
      action: 'observe_only',
      actor: 'sidecar',
      responsibleActor: 'external_owner',
      reasonCode: 'attempt_settled_inject_only',
    },
  );
});
