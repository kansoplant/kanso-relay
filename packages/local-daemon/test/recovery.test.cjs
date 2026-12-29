'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  classifyRecovery, mapRouteOutcome, laneBlocker, deriveAttempts, isClosed,
  isAwaitingCanonicalSettlement,
} = require('../dist/attempt-machine');
const { binding } = require('./helpers.cjs');

function attempt(transitions, outcome = null) {
  const last = transitions[transitions.length - 1];
  let disposition = null;
  if (outcome) disposition = mapRouteOutcome(outcome).disposition;
  if (transitions.includes('admission_denied')) disposition = 'failed_before_effect';
  if (transitions.includes('aborted_before_effect')) disposition = 'aborted_before_effect';
  if (transitions.includes('reconciled_not_injected')) disposition = 'reconciled_not_injected';
  return {
    commandId: 'cmd-1',
    binding: binding(),
    transitions,
    lastTransition: last,
    outcome,
    disposition,
    reasonCode: null,
    canonicalDisposition:
      transitions.includes('canonical_confirmed') ||
      transitions.includes('evidence_reported') ? disposition : null,
    settledDisposition: last === 'settled' ? disposition : null,
    evidenceId: outcome === 'delivered_evidence' ? 'ev-1' : null,
    receiptRef: null,
    grant: null,
    expectedPoolLease: null,
    firstTsMs: 0,
    lastTsMs: 0,
  };
}

const intact = { tornTailAfter: false, serverAdmission: 'unknown' };
const torn = { tornTailAfter: true, serverAdmission: 'unknown' };

test('recovery table: proven-not-injected rows', () => {
  // Null attempt is not_started ONLY with registered continuity plus
  // authoritative outstanding=none; unknown anything holds.
  assert.equal(classifyRecovery(null, {
    tornTailAfter: false, serverAdmission: 'unknown',
    continuity: 'registered', authoritativeOutstanding: 'none',
  }), 'not_started');
  assert.equal(classifyRecovery(null, intact), 'hold_unknown');
  assert.equal(classifyRecovery(null, {
    tornTailAfter: false, serverAdmission: 'none',
  }), 'hold_unknown');
  assert.equal(classifyRecovery(null, {
    tornTailAfter: false, serverAdmission: 'unknown',
    continuity: 'registered', authoritativeOutstanding: 'unknown',
  }), 'hold_unknown');
  assert.equal(classifyRecovery(null, {
    tornTailAfter: false, serverAdmission: 'unknown',
    continuity: 'unregistered', authoritativeOutstanding: 'none',
  }), 'hold_unknown');
  assert.equal(classifyRecovery(null, {
    tornTailAfter: false, serverAdmission: 'granted',
    continuity: 'registered', authoritativeOutstanding: 'none',
  }), 'hold_unknown');
  assert.equal(
    classifyRecovery(attempt(['intent_prepared']),
      { tornTailAfter: false, serverAdmission: 'none' }),
    'abort_before_effect',
  );
  assert.equal(
    classifyRecovery(attempt(['intent_prepared', 'admission_granted']), intact),
    'abort_before_effect',
  );
});

test('recovery table: unknown admission holds, never reinjects', () => {
  assert.equal(classifyRecovery(attempt(['intent_prepared']), intact), 'hold_unknown');
  assert.equal(
    classifyRecovery(attempt(['intent_prepared', 'admission_unknown']), intact),
    'hold_unknown',
  );
  assert.equal(
    classifyRecovery(
      attempt(['intent_prepared', 'admission_unknown']),
      { tornTailAfter: false, serverAdmission: 'none' }),
    'abort_before_effect',
  );
  assert.equal(classifyRecovery(null, torn), 'hold_unknown');
  assert.equal(
    classifyRecovery(null, { tornTailAfter: true, serverAdmission: 'none' }),
    'hold_unknown',
  );
  assert.equal(
    classifyRecovery(null, {
      tornTailAfter: true, serverAdmission: 'none',
      continuity: 'registered', authoritativeOutstanding: 'none',
    }),
    'not_started',
  );
});

test('recovery table: crash after admission/inject is in_doubt', () => {
  assert.equal(
    classifyRecovery(attempt(['intent_prepared', 'admission_granted']), torn),
    'in_doubt',
  );
  assert.equal(
    classifyRecovery(
      attempt(['intent_prepared', 'admission_granted', 'inject_started']), intact),
    'in_doubt',
  );
  assert.equal(
    classifyRecovery(
      attempt(['intent_prepared', 'admission_granted', 'inject_started',
        'outcome_recorded'], 'ambiguous'), intact),
    'in_doubt',
  );
  assert.equal(
    classifyRecovery(attempt(['intent_prepared', 'in_doubt']), intact),
    'in_doubt',
  );
});

test('recovery table: any disposition confirms canonically, then settles', () => {
  for (const outcome of [
    'delivered_evidence', 'waiting_before_accept',
    'refused_before_accept', 'failed_before_effect',
  ]) {
    assert.equal(
      classifyRecovery(
        attempt(['intent_prepared', 'inject_started', 'outcome_recorded'],
          outcome), intact),
      'confirm_canonical', outcome,
    );
  }
  assert.equal(
    classifyRecovery(
      attempt(['intent_prepared', 'outcome_recorded', 'canonical_confirmed'],
        'delivered_evidence'), intact),
    'confirm_canonical',
  );
  assert.equal(
    classifyRecovery(attempt(['intent_prepared', 'admission_denied']), intact),
    'confirm_canonical',
  );
  assert.equal(
    classifyRecovery(
      attempt(['intent_prepared', 'admission_granted', 'aborted_before_effect']),
      intact),
    'confirm_canonical',
  );
  assert.equal(
    classifyRecovery(attempt(['intent_prepared', 'settled']), intact),
    'closed',
  );
});

test('J1: only settled closes an attempt; pending dispositions block', () => {
  const pending = [
    attempt(['intent_prepared', 'admission_denied']),
    attempt(['intent_prepared', 'admission_granted', 'aborted_before_effect']),
    attempt(['intent_prepared', 'inject_started', 'outcome_recorded'],
      'waiting_before_accept'),
    attempt(['intent_prepared', 'inject_started', 'outcome_recorded',
      'canonical_confirmed'], 'delivered_evidence'),
    attempt(['intent_prepared', 'reconciled_not_injected']),
  ];
  for (const a of pending) {
    assert.equal(isClosed(a), false, a.lastTransition);
    assert.equal(isAwaitingCanonicalSettlement(a), true, a.lastTransition);
  }
  assert.equal(isClosed(attempt(['intent_prepared', 'settled'])), true);
});

test('route outcomes: ambiguous/protocol mismatch never retry', () => {
  for (const outcome of ['ambiguous', 'protocol_mismatch']) {
    const mapping = mapRouteOutcome(outcome);
    assert.equal(mapping.disposition, 'in_doubt');
    assert.equal(mapping.mayRetryAsNewAttempt, false);
    assert.equal(mapping.reinjectSameAttempt, false);
  }
  for (const outcome of [
    'delivered_evidence', 'waiting_before_accept',
    'refused_before_accept', 'failed_before_effect',
  ]) {
    assert.equal(mapRouteOutcome(outcome).reinjectSameAttempt, false);
  }
});

test('in_doubt attempt blocks the lane for the next attempt', () => {
  const records = [{
    v: 1, seq: 1, tsMs: 0, registrationId: 'reg-1', commandId: 'cmd-1',
    transition: 'in_doubt', binding: binding(), detail: {},
    prevHash: 'x', hash: 'y',
  }];
  const attempts = deriveAttempts(records);
  assert.equal(laneBlocker(attempts).commandId, 'cmd-1');
  assert.equal(laneBlocker(attempts, 'cmd-1'), null);
});
