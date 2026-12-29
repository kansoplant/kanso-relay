'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseRegistration, assertGenerationAdvance, assertBindingMatchesRegistration,
} = require('../dist/registration');
const {
  evaluatePoolLease, assertPoolLeaseOk, decidePoolLeaseLifecycle,
} = require('../dist/pool-lease');
const { registration, binding, poolOk } = require('./helpers.cjs');

test('valid static registration parses as one recipient/home/thread', () => {
  const reg = parseRegistration(registration());
  assert.equal(reg.recipientId, 'recipient-a');
  assert.equal(reg.homeRef, 'codex-home-a');
  assert.equal(reg.providerThreadRef, 'thread-a');
  assert.equal(reg.accountHomeIdentity, 'acct-home-a');
});

test('registration rejects credential material and account lists', () => {
  for (const extra of [
    { authToken: 'secret' },
    { accounts: ['a', 'b'] },
    { homes: ['h1', 'h2'] },
    { apiKey: 'k' },
  ]) {
    assert.throws(
      () => parseRegistration(registration(extra)),
      (e) => e.code === 'registration_invalid',
    );
  }
});

test('registration rejects paths, wrong provider/route, bad generation', () => {
  for (const bad of [
    registration({ homeRef: 'C:\\Users\\x\\.codex' }),
    registration({ homeRef: '../escape' }),
    registration({ providerKind: 'other' }),
    registration({ routeKind: 'both' }),
    registration({ registrationGeneration: 0 }),
    registration({ poolLeaseRequirement: { mode: 'acquire-any', leaseScope: 'inject_only', ownership: 'external_owned' } }),
    registration({ poolLeaseRequirement: { mode: 'check' } }),
    registration({ poolLeaseRequirement: { mode: 'check', leaseScope: 'forever', ownership: 'external_owned' } }),
    registration({ nodeTokenRef: 'Bearer abc.def' }),
  ]) {
    assert.throws(() => parseRegistration(bad), (e) => e.code === 'registration_invalid');
  }
});

test('generation only advances; same generation cannot rebind', () => {
  const current = parseRegistration(registration());
  assertGenerationAdvance(current, parseRegistration(registration()));
  assertGenerationAdvance(
    current,
    parseRegistration(registration({ registrationGeneration: 4, providerThreadRef: 'thread-b' })),
  );
  assert.throws(
    () => assertGenerationAdvance(
      current, parseRegistration(registration({ providerThreadRef: 'thread-b' }))),
    (e) => e.code === 'binding_mismatch',
  );
  assert.throws(
    () => assertGenerationAdvance(
      current, parseRegistration(registration({ registrationGeneration: 2 }))),
    (e) => e.code === 'binding_mismatch',
  );
});

test('binding must match registration exactly', () => {
  const reg = parseRegistration(registration());
  assertBindingMatchesRegistration(binding(), reg);
  for (const bad of [
    binding({ recipientId: 'recipient-b' }),
    binding({ providerThreadRef: 'thread-b' }),
    binding({ homeIdentityLocal: 'vol1:other' }),
    binding({ registrationGeneration: 2 }),
    binding({ routeKind: 'app_server' }),
    binding({ registrationId: 'reg-other' }),
    binding({ accountHomeIdentity: 'acct-home-b' }),
  ]) {
    assert.throws(
      () => assertBindingMatchesRegistration(bad, reg),
      (e) => e.code === 'binding_mismatch',
    );
  }
});

const request = {
  registrationId: 'reg-1',
  registrationGeneration: 3,
  sessionGeneration: 7,
  recipientId: 'recipient-a',
  homeRef: 'codex-home-a',
  purpose: 'recheck',
  expectedOwnership: 'external_owned',
  expectedLeaseScope: 'inject_only',
  expectedPoolLeaseRef: 'pool-lease-1',
  expectedFencingEpoch: 11,
};

test('pool lease C2: only exact registration/generations/owner/fence passes', () => {
  const now = 1_000_000;
  const ok = (overrides = {}) => poolOk(request, {
    expiresAtMs: now + 60_000, ...overrides,
  });
  assert.equal(evaluatePoolLease(ok(), request, now, 5_000), 'ok');
  assert.equal(evaluatePoolLease(
    ok({ expiresAtMs: now + 1_000 }), request, now, 5_000), 'stale');
  // Same home, wrong owner / scope / generations / recipient: unknown.
  for (const bad of [
    { ownership: 'sidecar_owned' },
    { leaseScope: 'session_processing' },
    { registrationGeneration: 4 },
    { sessionGeneration: 8 },
    { recipientId: 'recipient-b' },
    { registrationId: 'reg-2' },
    { homeRef: 'codex-home-b' },
    { poolLeaseRef: '' },
    { fencingEpoch: 0 },
  ]) {
    assert.equal(evaluatePoolLease(ok(bad), request, now, 5_000),
      'unknown', JSON.stringify(bad));
  }
  // Same home, superseded lease/fence: stale, never ok.
  assert.equal(evaluatePoolLease(
    ok({ poolLeaseRef: 'pool-lease-2' }), request, now, 5_000), 'stale');
  assert.equal(evaluatePoolLease(
    ok({ fencingEpoch: 12 }), request, now, 5_000), 'stale');
  assert.equal(evaluatePoolLease(
    { kind: 'denied', registrationId: 'reg-1', homeRef: 'codex-home-a', reasonCode: 'leased' },
    request, now, 5_000), 'denied');
  assert.equal(evaluatePoolLease(
    { kind: 'unknown', registrationId: 'reg-1', homeRef: 'codex-home-a', reasonCode: 'timeout' },
    request, now, 5_000), 'unknown');
  // Recheck without an expected lease can never pass.
  assert.equal(evaluatePoolLease(ok(), {
    ...request, expectedPoolLeaseRef: null, expectedFencingEpoch: null,
  }, now, 5_000), 'unknown');
  // Pre-intent with no expected lease establishes the candidate only.
  assert.equal(evaluatePoolLease(ok(), {
    ...request, purpose: 'pre_intent',
    expectedPoolLeaseRef: null, expectedFencingEpoch: null,
  }, now, 5_000), 'ok');
});

test('pool lease: checker failure or unknown fails closed, no fallback home', async () => {
  await assert.rejects(
    assertPoolLeaseOk(
      { check: async () => { throw new Error('down'); } }, request, 0, 1),
    (e) => e.code === 'pool_lease_unknown',
  );
  await assert.rejects(
    assertPoolLeaseOk(
      { check: async (req) => ({
          kind: 'unknown', registrationId: req.registrationId,
          homeRef: req.homeRef, reasonCode: 'x',
        }) },
      request, 0, 1),
    (e) => e.code === 'pool_lease_unknown',
  );
  const ok = await assertPoolLeaseOk(
    { check: async (req) => {
        assert.equal(req.homeRef, 'codex-home-a');
        assert.equal(req.purpose, 'recheck');
        assert.equal(req.expectedPoolLeaseRef, 'pool-lease-1');
        return poolOk(req, { expiresAtMs: 100_000 });
      } },
    request, 0, 1);
  assert.equal(ok.kind, 'ok');
  assert.equal(ok.poolLeaseRef, 'pool-lease-1');
});

test('R6 lifecycle: external-owned lease is observe-only for sidecar', () => {
  const base = {
    leaseScope: 'session_processing',
    poolLeaseRef: 'pool-lease-1',
    fencingEpoch: 11,
    sessionActive: true,
    attemptSettled: true,
    attemptAcked: true,
    stopReceipt: null,
    handoverReceipt: null,
  };
  // Settled + ACK do not end renew duty; external owner renews.
  assert.deepEqual(
    decidePoolLeaseLifecycle({ ...base, ownership: 'external_owned' }),
    {
      action: 'observe_only', actor: 'sidecar',
      responsibleActor: 'external_owner',
      reasonCode: 'session_active_renew_duty',
    },
  );
  assert.deepEqual(
    decidePoolLeaseLifecycle({ ...base, ownership: 'sidecar_owned' }),
    { action: 'renew', actor: 'sidecar', reasonCode: 'session_active_renew_duty' },
  );
  // Stop receipt: release belongs to the owner, never the sidecar
  // when external_owned.
  const stopped = {
    ...base, sessionActive: false,
    stopReceipt: {
      poolLeaseRef: 'pool-lease-1', fencingEpoch: 11,
      stoppedBy: 'external_owner', sessionStoppedAtMs: 1, receiptRef: 'sr-1',
    },
  };
  assert.equal(
    decidePoolLeaseLifecycle({ ...stopped, ownership: 'external_owned' }).action,
    'observe_only',
  );
  assert.equal(
    decidePoolLeaseLifecycle({
      ...stopped, ownership: 'sidecar_owned',
      stopReceipt: { ...stopped.stopReceipt, stoppedBy: 'sidecar' },
    }).action,
    'release',
  );
  // No receipt + inactive session: hold, never blind release.
  assert.equal(
    decidePoolLeaseLifecycle({
      ...base, ownership: 'external_owned', sessionActive: false,
    }).action,
    'hold_for_receipt',
  );
  // Mismatched stop receipt holds.
  assert.equal(
    decidePoolLeaseLifecycle({
      ...stopped, ownership: 'external_owned',
      stopReceipt: { ...stopped.stopReceipt, fencingEpoch: 12 },
    }).action,
    'hold_for_receipt',
  );
});
