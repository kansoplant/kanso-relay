'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
// Operator surface contract (packet 4D): status/stop/health reason,
// held/in-doubt metadata, reconcile by receipt, rollback. There is
// deliberately no force-resend action anywhere in this surface.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  OPERATOR_ACTIONS, buildOperatorStatus, planStop,
  evaluateReconcileRequest, evaluateRollbackPreconditions,
  WindowsDurabilityBinding, PosixDurabilityBinding, deriveAttempts,
} = require('../dist/index');

function binding(commandId) {
  return {
    recipientId: 'recipient-1', messageId: 'message-1',
    deliveryId: 'delivery-1', attemptId: 'attempt-1', attemptNo: 1,
    nodeId: 'node-1', registrationId: 'registration-1',
    registrationGeneration: 1, sessionGeneration: 1, routeEpoch: 1,
    claimLeaseId: 'lease-1', providerThreadRef: 'thread-ref',
    homeIdentityLocal: 'home-local', accountHomeIdentity: 'home-opaque',
    routeKind: 'queue', commandId, payloadDigest: 'a'.repeat(64),
    capabilityVersion: 1,
  };
}

let seq = 0;
function record(commandId, transition, detail = {}) {
  seq += 1;
  return {
    v: 1, seq, tsMs: 1000 + seq, registrationId: 'registration-1',
    commandId, transition, binding: binding(commandId), detail,
    prevHash: 'b'.repeat(64), hash: 'c'.repeat(64),
  };
}

function status(records, overrides = {}) {
  return buildOperatorStatus({
    enabled: true, registrationGeneration: 3, routeKind: 'queue',
    records, durability: new PosixDurabilityBinding().capabilities(),
    nowMs: 5000, ...overrides,
  });
}

test('operator actions contain no force-resend', () => {
  assert.ok(!OPERATOR_ACTIONS.some((a) => /force|resend|reinject/.test(a)));
  assert.deepEqual([...OPERATOR_ACTIONS].sort(), [
    'disable', 'health', 'list_held', 'reconcile_proven_not_injected',
    'reconcile_receipt', 'rollback_route', 'status', 'stop',
  ]);
});

test('status: ready when nothing open; rollback offered when stopped', () => {
  seq = 0;
  const records = [
    record('cmd-1', 'intent_prepared'),
    record('cmd-1', 'outcome_recorded', { outcome: 'delivered_evidence' }),
    record('cmd-1', 'canonical_confirmed', { disposition: 'delivered' }),
    record('cmd-1', 'settled', { disposition: 'delivered' }),
  ];
  const ready = status(records);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.attemptsOpen, 0);
  assert.ok(!ready.allowedActions.includes('rollback_route'));
  const stopped = status(records, { enabled: false });
  assert.equal(stopped.state, 'disabled');
  assert.ok(stopped.allowedActions.includes('rollback_route'));
});

test('status: in-doubt metadata, reason codes, no secrets or paths', () => {
  seq = 0;
  const records = [
    record('cmd-2', 'intent_prepared'),
    record('cmd-2', 'inject_started'),
    record('cmd-2', 'in_doubt', { reasonCode: 'submit_ambiguous' }),
  ];
  const result = status(records);
  assert.equal(result.state, 'in_doubt');
  assert.ok(result.reasonCodes.includes('lane_blocked_in_doubt'));
  assert.equal(result.inDoubt.length, 1);
  assert.equal(result.inDoubt[0].commandId, 'cmd-2');
  assert.equal(result.inDoubt[0].reasonCode, 'submit_ambiguous');
  assert.equal(result.inDoubt[0].laneBlocked, true);
  assert.ok(result.oldestInDoubtAgeMs > 0);
  assert.ok(result.allowedActions.includes('reconcile_receipt'));
  assert.ok(!result.allowedActions.includes('rollback_route'));
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('thread-ref'));
  assert.ok(!serialized.includes('home-local'));
  assert.ok(!serialized.includes('a'.repeat(64)));
});

test('status: native_unavailable on unlinked Windows binding', () => {
  const result = status([], {
    durability: new WindowsDurabilityBinding(null, null).capabilities(),
  });
  assert.equal(result.state, 'native_unavailable');
  assert.ok(result.reasonCodes.includes('native_unavailable'));
  assert.equal(result.durability.powerLossDurability, 'not_claimed');
  assert.equal(result.durability.namespacePersistence, 'unqualified');
});

test('status: canonical pending is its own state', () => {
  seq = 0;
  const records = [
    record('cmd-3', 'intent_prepared'),
    record('cmd-3', 'outcome_recorded', { outcome: 'delivered_evidence' }),
  ];
  const result = status(records);
  assert.equal(result.state, 'canonical_pending');
  assert.equal(result.canonicalPending, 1);
});

test('stop plan: claims stop first, never kill mid-submit', () => {
  assert.deepEqual(planStop(true), {
    stopNewClaimsFirst: true,
    currentAttempt: 'finish_to_safe_boundary',
    killMidSubmitWithoutHold: false,
  });
  assert.equal(planStop(false).currentAttempt, 'journal_hold');
});

test('reconcile: receipt/proven only, assertion refuses, never resend', () => {
  seq = 0;
  const records = [
    record('cmd-4', 'intent_prepared'),
    record('cmd-4', 'inject_started'),
    record('cmd-4', 'in_doubt'),
  ];
  const attempt = deriveAttempts(records).get('cmd-4');
  assert.equal(evaluateReconcileRequest({
    attempt, evidenceKind: 'exact_receipt', serverConfirmed: true,
  }).allowed, true);
  assert.equal(evaluateReconcileRequest({
    attempt, evidenceKind: 'proven_not_injected', serverConfirmed: true,
  }).allowed, true);
  const assertion = evaluateReconcileRequest({
    attempt, evidenceKind: 'operator_assertion', serverConfirmed: true,
  });
  assert.equal(assertion.allowed, false);
  assert.equal(assertion.reasonCode, 'operator_assertion_not_evidence');
  assert.equal(evaluateReconcileRequest({
    attempt, evidenceKind: 'exact_receipt', serverConfirmed: false,
  }).allowed, false);
  assert.equal(evaluateReconcileRequest({
    attempt: null, evidenceKind: 'exact_receipt', serverConfirmed: true,
  }).allowed, false);
  for (const evidenceKind of [
    'exact_receipt', 'proven_not_injected', 'operator_assertion',
  ]) {
    assert.equal(evaluateReconcileRequest({
      attempt, evidenceKind, serverConfirmed: true,
    }).mayFreshSubmit, false);
  }
});

test('rollback: blocked by unresolved attempts or running daemon', () => {
  seq = 0;
  const inDoubt = [
    record('cmd-5', 'intent_prepared'),
    record('cmd-5', 'in_doubt'),
  ];
  const blocked = evaluateRollbackPreconditions({
    records: inDoubt, daemonStopped: true,
  });
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.blockers.some((b) => b.startsWith('in_doubt_unresolved')));

  seq = 0;
  const settled = [
    record('cmd-6', 'intent_prepared'),
    record('cmd-6', 'settled', { disposition: 'delivered' }),
  ];
  assert.equal(evaluateRollbackPreconditions({
    records: settled, daemonStopped: false,
  }).allowed, false);
  assert.deepEqual(evaluateRollbackPreconditions({
    records: settled, daemonStopped: true,
  }), { allowed: true, blockers: [] });
  assert.equal(evaluateRollbackPreconditions({
    records: [], daemonStopped: true,
  }).allowed, true);
});
