'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Sidecar } = require('../dist/sidecar');
const { parseRegistration } = require('../dist/registration');
const { mintSubmitPermit } = require('../dist/submit-permit');
const {
  tmpDir, registration, binding, provisionJournal, poolOk, permissionOk,
  admissionGranted, preflightOk,
} = require('./helpers.cjs');

function setup(t, overrides = {}) {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  t.after(() => journal.close());
  const calls = {
    pool: [], admission: 0, permissionRecheck: 0, preflight: 0,
    submit: 0, canonical: [],
  };
  const deps = {
    registration: parseRegistration(registration()),
    journal,
    pool: {
      check: async (req) => { calls.pool.push(req); return poolOk(req); },
    },
    admission: {
      requestAdmission: async (req) => {
        calls.admission += 1;
        return admissionGranted(req);
      },
      recheckInjectPermission: async () => {
        calls.permissionRecheck += 1;
        return permissionOk();
      },
    },
    preflight: {
      check: async (req) => { calls.preflight += 1; return preflightOk(req); },
    },
    route: {
      submit: async (permit, b) => {
        calls.submit += 1;
        permit.consume(b, Date.now());
        return { outcome: 'delivered_evidence', evidenceId: 'ev-1', receiptRef: 'rc-1' };
      },
    },
    canonical: {
      confirm: async (req) => { calls.canonical.push(req); return 'canonical'; },
    },
    ...overrides,
  };
  return { journal, calls, sidecar: new Sidecar(deps), deps };
}

function transitions(journal) {
  return journal.allRecords.map((r) => r.transition);
}

function abortedReason(journal) {
  const record = journal.allRecords.find(
    (r) => r.transition === 'aborted_before_effect');
  return record?.detail.reasonCode;
}

test('J-A1: permission invalidated during awaited Pool recheck => 0 submits', async (t) => {
  let invalidated = false;
  const { journal, calls, sidecar } = setup(t, {
    pool: {
      check: async (req) => {
        calls.pool.push(req);
        if (req.purpose === 'recheck') {
          // Server-side invalidation lands while Pool check is awaited.
          await new Promise((res) => setImmediate(res));
          invalidated = true;
        }
        return poolOk(req);
      },
    },
    admission: {
      requestAdmission: async (req) => admissionGranted(req),
      recheckInjectPermission: async () => {
        calls.permissionRecheck += 1;
        assert.ok(invalidated, 'recheck runs after Pool await');
        return {
          allowed: false, checkedAtMs: Date.now(),
          validUntilMs: null, denialCode: 'lease_expired',
        };
      },
    },
  });
  const result = await sidecar.runAttempt(binding());
  assert.deepEqual(result, { status: 'settled', disposition: 'aborted_before_effect' });
  assert.equal(calls.submit, 0);
  assert.ok(!transitions(journal).includes('inject_started'));
  assert.equal(abortedReason(journal), 'inject_permission_denied:lease_expired');
  assert.equal(calls.canonical[0].disposition, 'aborted_before_effect');
  assert.equal(calls.canonical[0].admissionId, 'adm-1');
});

test('J-A1: permission expiry during awaited preflight => 0 submits', async (t) => {
  const start = 1_000_000;
  let clock = start;
  const validUntil = start + 60_000;
  const { journal, calls, sidecar } = setup(t, {
    nowMs: () => clock,
    pool: {
      check: async (req) => {
        calls.pool.push(req);
        return poolOk(req, { expiresAtMs: start + 3_600_000 });
      },
    },
    admission: {
      requestAdmission: async (req) => admissionGranted(req, {}, {
        checkedAtMs: start, validUntilMs: validUntil,
      }),
      // Recheck still reports the same bound; time has moved past it.
      recheckInjectPermission: async () => permissionOk({
        checkedAtMs: start, validUntilMs: validUntil,
      }),
    },
    preflight: {
      check: async (req) => {
        calls.preflight += 1;
        clock = validUntil + 1; // expiry lands during the await
        return preflightOk(req, { observedAtMs: clock });
      },
    },
  });
  const result = await sidecar.runAttempt(binding());
  assert.deepEqual(result, { status: 'settled', disposition: 'aborted_before_effect' });
  assert.equal(calls.submit, 0);
  assert.ok(!transitions(journal).includes('inject_started'));
  assert.equal(abortedReason(journal), 'inject_permission_expired');
});

test('J-A1: permission expiry during awaited Pool recheck => 0 submits', async (t) => {
  const start = 2_000_000;
  let clock = start;
  const validUntil = start + 30_000;
  const { journal, calls, sidecar } = setup(t, {
    nowMs: () => clock,
    pool: {
      check: async (req) => {
        calls.pool.push(req);
        if (req.purpose === 'recheck') clock = validUntil - 1_000;
        return poolOk(req, { expiresAtMs: start + 3_600_000 });
      },
    },
    admission: {
      requestAdmission: async (req) => admissionGranted(req, {}, {
        checkedAtMs: start, validUntilMs: validUntil,
      }),
      recheckInjectPermission: async () => permissionOk({
        checkedAtMs: start, validUntilMs: validUntil,
      }),
    },
    preflight: {
      check: async (req) => preflightOk(req, { observedAtMs: clock }),
    },
  });
  // Inside minPermissionValidityMs (5s) at gate exit: too late to inject.
  const result = await sidecar.runAttempt(binding());
  assert.equal(result.disposition, 'aborted_before_effect');
  assert.equal(calls.submit, 0);
  assert.equal(abortedReason(journal), 'inject_permission_expired');
});

test('J-A1: grant for a different binding holds, never injects', async (t) => {
  const { journal, calls, sidecar } = setup(t, {
    admission: {
      requestAdmission: async (req) => {
        const granted = admissionGranted(req);
        granted.grant.binding = { ...req.binding, sessionGeneration: 99 };
        return granted;
      },
      recheckInjectPermission: async () => permissionOk(),
    },
  });
  assert.deepEqual(await sidecar.runAttempt(binding()), { status: 'hold_unknown' });
  assert.equal(calls.submit, 0);
  assert.equal(calls.permissionRecheck, 0);
  assert.deepEqual(transitions(journal), [
    'journal_initialized', 'intent_prepared', 'admission_unknown',
  ]);
});

test('J-A1: historical grant denied, fresh recheck allowed => one submit', async (t) => {
  const { calls, sidecar } = setup(t, {
    admission: {
      requestAdmission: async (req) => admissionGranted(req, {}, {
        allowed: false, validUntilMs: null, denialCode: 'lease_expired',
      }),
      recheckInjectPermission: async () => permissionOk(),
    },
  });
  const result = await sidecar.runAttempt(binding());
  assert.deepEqual(result, { status: 'settled', disposition: 'delivered' });
  assert.equal(calls.submit, 1);
});

test('J-A1: preflight model/policy/process/thread/idle/integrity gate', async (t) => {
  for (const [field, reason] of [
    ['modelOk', 'preflight_model_mismatch'],
    ['policyOk', 'preflight_policy_mismatch'],
    ['processOk', 'preflight_process_mismatch'],
    ['threadOk', 'preflight_thread_mismatch'],
    ['idle', 'preflight_not_idle'],
    ['integrityOk', 'preflight_integrity_failed'],
  ]) {
    const { journal, calls, sidecar } = setup(t, {
      preflight: {
        check: async (req) => preflightOk(req, { [field]: false }),
      },
    });
    const result = await sidecar.runAttempt(binding());
    assert.equal(result.disposition, 'aborted_before_effect', field);
    assert.equal(calls.submit, 0, field);
    assert.equal(abortedReason(journal), reason, field);
  }
  // Observation bound to another thread, and stale observation.
  for (const [overrides, reason] of [
    [{ providerThreadRef: 'thread-other' }, 'preflight_binding_mismatch'],
    [{ observedAtMs: Date.now() - 60_000 }, 'preflight_observation_stale'],
  ]) {
    const { journal, calls, sidecar } = setup(t, {
      preflight: { check: async (req) => preflightOk(req, overrides) },
    });
    const result = await sidecar.runAttempt(binding());
    assert.equal(result.disposition, 'aborted_before_effect', reason);
    assert.equal(calls.submit, 0, reason);
    assert.equal(abortedReason(journal), reason);
  }
});

test('J-A2: Pool recheck same-home wrong owner/generation/fence => 0 submits', async (t) => {
  for (const [bad, reason] of [
    [{ ownership: 'sidecar_owned' }, 'pool_lease_unknown'],
    [{ leaseScope: 'session_processing' }, 'pool_lease_unknown'],
    [{ registrationGeneration: 4 }, 'pool_lease_unknown'],
    [{ sessionGeneration: 8 }, 'pool_lease_unknown'],
    [{ recipientId: 'recipient-b' }, 'pool_lease_unknown'],
    [{ poolLeaseRef: 'pool-lease-2' }, 'pool_lease_stale'],
    [{ fencingEpoch: 12 }, 'pool_lease_stale'],
  ]) {
    const { journal, calls, sidecar } = setup(t, {
      pool: {
        check: async (req) => {
          calls.pool.push(req);
          return poolOk(req, req.purpose === 'recheck' ? bad : {});
        },
      },
    });
    const result = await sidecar.runAttempt(binding());
    assert.equal(result.disposition, 'aborted_before_effect', JSON.stringify(bad));
    assert.equal(calls.submit, 0, JSON.stringify(bad));
    assert.equal(abortedReason(journal), reason, JSON.stringify(bad));
    // Recheck named the expected lease persisted from pre_intent.
    const recheck = calls.pool.find((r) => r.purpose === 'recheck');
    assert.equal(recheck.expectedPoolLeaseRef, 'pool-lease-1');
    assert.equal(recheck.expectedFencingEpoch, 11);
    assert.equal(recheck.expectedOwnership, 'external_owned');
    assert.equal(recheck.sessionGeneration, 7);
    assert.equal(recheck.registrationId, 'reg-1');
  }
});

test('J-A2: expected lease + grant persisted in attempt; projections split', async (t) => {
  const { journal, calls, sidecar } = setup(t);
  const result = await sidecar.runAttempt(binding());
  assert.equal(result.status, 'settled');
  for (const transition of ['intent_prepared', 'admission_granted', 'inject_started']) {
    const record = journal.allRecords.find((r) => r.transition === transition);
    assert.equal(record.detail.poolLeaseRef, 'pool-lease-1', transition);
    assert.equal(record.detail.poolFencingEpoch, 11, transition);
    assert.equal(record.detail.poolOwnership, 'external_owned', transition);
    assert.equal(record.detail.poolLeaseScope, 'inject_only', transition);
  }
  const granted = journal.allRecords.find(
    (r) => r.transition === 'admission_granted');
  assert.equal(granted.detail.admissionId, 'adm-1');
  assert.equal(granted.detail.permissionAllowed, true);
  assert.ok(granted.detail.permissionValidUntilMs > Date.now());
  const attempt = sidecar.attempts().get('cmd-1');
  assert.equal(attempt.grant.admissionId, 'adm-1');
  assert.equal(attempt.grant.permission.allowed, true);
  assert.equal(attempt.expectedPoolLease.poolLeaseRef, 'pool-lease-1');
  assert.equal(attempt.expectedPoolLease.fencingEpoch, 11);
  // Pool port is local (homeRef + purpose); server canonical is not.
  assert.deepEqual(calls.pool.map((r) => r.purpose), ['pre_intent', 'recheck']);
  assert.equal(calls.pool[0].expectedPoolLeaseRef, null);
  assert.equal(calls.pool[0].homeRef, 'codex-home-a');
  const canonical = calls.canonical[0];
  assert.equal(canonical.binding.homeRef, undefined);
  assert.equal(canonical.binding.homeIdentityLocal, undefined);
  assert.equal(canonical.binding.providerThreadRef, undefined);
  assert.equal(canonical.binding.accountHomeIdentity, 'acct-home-a');
  assert.equal(canonical.admissionId, 'adm-1');
});

test('J-A1: SubmitPermit is one-shot and only after inject_started', async (t) => {
  let captured = null;
  const { journal, sidecar } = setup(t, {
    route: {
      submit: async (permit, b) => {
        captured = permit;
        // inject_started already durable when the permit exists.
        const last = journal.allRecords[journal.allRecords.length - 1];
        assert.equal(last.transition, 'inject_started');
        assert.equal(permit.facts.injectStartedSeq, last.seq);
        assert.equal(permit.facts.injectStartedHash, last.hash);
        assert.equal(permit.facts.admissionId, 'adm-1');
        assert.equal(permit.facts.poolLeaseRef, 'pool-lease-1');
        permit.consume(b, Date.now());
        assert.throws(
          () => permit.consume(b, Date.now()),
          (e) => e.code === 'submit_permit_consumed',
        );
        return { outcome: 'delivered_evidence', evidenceId: 'ev-1', receiptRef: 'rc-1' };
      },
    },
  });
  assert.equal((await sidecar.runAttempt(binding())).status, 'settled');
  assert.equal(captured.isConsumed, true);
  // Minting from anything but the durable inject_started record fails.
  const intent = journal.allRecords.find((r) => r.transition === 'intent_prepared');
  assert.throws(
    () => mintSubmitPermit({
      binding: binding(),
      admissionId: 'adm-1',
      injectStarted: intent,
      expectedLease: {
        poolLeaseRef: 'pool-lease-1', fencingEpoch: 11,
        ownership: 'external_owned', leaseScope: 'inject_only',
        expiresAtMs: Date.now() + 60_000,
      },
      permissionValidUntilMs: Date.now() + 60_000,
    }),
    (e) => e.code === 'submit_permit_requires_inject_started',
  );
});

test('J-A1: grant validation rejects mismatch/denied/expired permission', () => {
  const { grantRejectionReason } = require('../dist/admission');
  const { serverProjectionOf, assertServerProjectionClean } =
    require('../dist/projections');
  const now = Date.now();
  const grant = {
    admissionId: 'adm-1', admittedAtMs: now, idempotentReplay: false,
    binding: serverProjectionOf(binding()),
    injectPermission: permissionOk(),
  };
  assert.equal(grantRejectionReason(grant, binding(), now, 5_000), null);
  assert.match(
    grantRejectionReason(grant, binding({ sessionGeneration: 8 }), now, 5_000),
    /admission_grant_binding_mismatch:sessionGeneration/,
  );
  assert.match(
    grantRejectionReason({
      ...grant,
      injectPermission: {
        allowed: false, checkedAtMs: now, validUntilMs: null,
        denialCode: 'in_doubt_hold',
      },
    }, binding(), now, 5_000),
    /inject_permission_denied:in_doubt_hold/,
  );
  assert.equal(
    grantRejectionReason({
      ...grant,
      injectPermission: permissionOk({ validUntilMs: now + 1_000 }),
    }, binding(), now, 5_000),
    'inject_permission_expired',
  );
  assert.throws(
    () => assertServerProjectionClean({ homeRef: 'codex-home-a' }),
    (e) => e.code === 'local_field_in_server_projection',
  );
});

// J-B1: canonical grant-binding field set, hardcoded independently of
// the implementation list so dropping a field there fails here.
const CANONICAL_FIELDS = [
  'recipientId', 'messageId', 'deliveryId', 'attemptId', 'attemptNo',
  'nodeId', 'registrationId', 'registrationGeneration',
  'sessionGeneration', 'routeEpoch', 'claimLeaseId', 'commandId',
  'payloadDigest', 'capabilityVersion', 'accountHomeIdentity',
];
const STRING_FIELDS = [
  'recipientId', 'messageId', 'deliveryId', 'attemptId', 'nodeId',
  'registrationId', 'claimLeaseId', 'commandId', 'payloadDigest',
  'accountHomeIdentity',
];
const INTEGER_FIELDS = [
  'attemptNo', 'registrationGeneration', 'sessionGeneration',
  'routeEpoch', 'capabilityVersion',
];

test('J-B1: omitting any canonical grant field rejects the grant', () => {
  const { grantRejectionReason } = require('../dist/admission');
  const { serverProjectionOf, serverProjectionMismatches } =
    require('../dist/projections');
  const now = Date.now();
  const expected = serverProjectionOf(binding());
  const grantFor = (grantBinding) => ({
    admissionId: 'adm-1', admittedAtMs: now, idempotentReplay: false,
    binding: grantBinding,
    injectPermission: permissionOk(),
  });
  assert.deepEqual(serverProjectionMismatches({ ...expected }, expected), []);
  // Every identity/generation/lease field, omitted one at a time.
  for (const field of CANONICAL_FIELDS) {
    const partial = { ...expected };
    delete partial[field];
    assert.deepEqual(
      serverProjectionMismatches(partial, expected), [field], field);
    assert.equal(
      grantRejectionReason(grantFor(partial), binding(), now, 5_000),
      `admission_grant_binding_mismatch:${field}`, field);
  }
  // Empty and partial grant bindings report every absent field, in
  // canonical order.
  assert.deepEqual(serverProjectionMismatches({}, expected), CANONICAL_FIELDS);
  assert.equal(
    grantRejectionReason(grantFor({}), binding(), now, 5_000),
    `admission_grant_binding_mismatch:${CANONICAL_FIELDS.join(',')}`,
  );
  const partial = {
    recipientId: expected.recipientId, messageId: expected.messageId,
  };
  assert.deepEqual(
    serverProjectionMismatches(partial, expected), CANONICAL_FIELDS.slice(2));
  // Non-object supplied bindings mismatch on every required field.
  for (const bad of [null, undefined, 'grant', 42, true, []]) {
    assert.deepEqual(
      serverProjectionMismatches(bad, expected), CANONICAL_FIELDS,
      String(bad));
  }
  // Unknown keys reject, reported after required fields, sorted; a
  // local-only field in a grant binding is unknown here too.
  assert.deepEqual(
    serverProjectionMismatches(
      { ...expected, zeta: 1, alpha: 2, homeRef: 'codex-home-a' }, expected),
    ['alpha', 'homeRef', 'zeta'],
  );
  assert.match(
    grantRejectionReason(
      grantFor({ ...expected, homeRef: 'codex-home-a' }),
      binding(), now, 5_000),
    /admission_grant_binding_mismatch:homeRef/,
  );
});

test('J-B1: malformed canonical grant field values reject the grant', () => {
  const { grantRejectionReason } = require('../dist/admission');
  const { serverProjectionOf, serverProjectionMismatches } =
    require('../dist/projections');
  const now = Date.now();
  const expected = serverProjectionOf(binding());
  const grantFor = (grantBinding) => ({
    admissionId: 'adm-1', admittedAtMs: now, idempotentReplay: false,
    binding: grantBinding,
    injectPermission: permissionOk(),
  });
  for (const field of STRING_FIELDS) {
    for (const bad of ['', 42, null, undefined, {}, []]) {
      const malformed = { ...expected, [field]: bad };
      assert.deepEqual(
        serverProjectionMismatches(malformed, expected), [field],
        `${field}=${JSON.stringify(bad)}`);
      assert.equal(
        grantRejectionReason(grantFor(malformed), binding(), now, 5_000),
        `admission_grant_binding_mismatch:${field}`, field);
    }
  }
  for (const field of INTEGER_FIELDS) {
    for (const bad of ['1', 1.5, Number.NaN, Number.POSITIVE_INFINITY,
      null, undefined, -1, {}]) {
      const malformed = { ...expected, [field]: bad };
      assert.deepEqual(
        serverProjectionMismatches(malformed, expected), [field],
        `${field}=${String(bad)}`);
    }
  }
  // Zero is malformed for positive counters, valid for epoch-style
  // counters only when it also equals the expected value.
  for (const field of ['attemptNo', 'registrationGeneration',
    'capabilityVersion']) {
    assert.deepEqual(
      serverProjectionMismatches({ ...expected, [field]: 0 }, expected),
      [field], field);
  }
  for (const field of ['sessionGeneration', 'routeEpoch']) {
    const zeroExpected = { ...expected, [field]: 0 };
    assert.deepEqual(
      serverProjectionMismatches({ ...zeroExpected }, zeroExpected), [], field);
  }
  // A malformed value cannot pass by matching a malformed expectation.
  const malformedExpected = { ...expected, attemptNo: 0, recipientId: '' };
  assert.deepEqual(
    serverProjectionMismatches({ ...malformedExpected }, malformedExpected),
    ['recipientId', 'attemptNo'],
  );
});

test('J-B1: empty/partial grant binding at intake holds, never injects', async (t) => {
  for (const mutate of [
    () => ({}),
    (req) => ({ recipientId: req.binding.recipientId }),
    (req) => {
      const partial = { ...req.binding };
      delete partial.claimLeaseId;
      delete partial.sessionGeneration;
      return partial;
    },
    (req) => ({ ...req.binding, homeRef: 'codex-home-a' }),
  ]) {
    const { journal, calls, sidecar } = setup(t, {
      admission: {
        requestAdmission: async (req) => {
          const granted = admissionGranted(req);
          granted.grant.binding = mutate(req);
          return granted;
        },
        recheckInjectPermission: async () => {
          calls.permissionRecheck += 1;
          return permissionOk();
        },
      },
    });
    assert.deepEqual(await sidecar.runAttempt(binding()),
      { status: 'hold_unknown' });
    assert.equal(calls.submit, 0);
    assert.equal(calls.permissionRecheck, 0);
    assert.equal(calls.preflight, 0);
    assert.deepEqual(transitions(journal), [
      'journal_initialized', 'intent_prepared', 'admission_unknown',
    ]);
  }
});

test('J-B1: empty/partial grant binding fails the pre-submit gate first', async () => {
  const { runPreSubmitGate } = require('../dist/pre-submit-gate');
  const { serverProjectionOf } = require('../dist/projections');
  const expected = serverProjectionOf(binding());
  const partial = { ...expected };
  delete partial.registrationGeneration;
  for (const [grantBinding, fields] of [
    [{}, CANONICAL_FIELDS],
    [partial, ['registrationGeneration']],
    ['not-an-object', CANONICAL_FIELDS],
  ]) {
    const calls = { pool: 0, preflight: 0, permissionRecheck: 0 };
    const result = await runPreSubmitGate({
      binding: binding(),
      registration: parseRegistration(registration()),
      grant: {
        admissionId: 'adm-1', admittedAtMs: Date.now(),
        idempotentReplay: false, binding: grantBinding,
        injectPermission: permissionOk(),
      },
      expectedLease: {
        poolLeaseRef: 'pool-lease-1', fencingEpoch: 11,
        ownership: 'external_owned', leaseScope: 'inject_only',
        expiresAtMs: Date.now() + 60_000,
      },
      journalAnchor: {},
      deps: {
        pool: { check: async () => { calls.pool += 1; } },
        admission: {
          requestAdmission: async () => { throw new Error('unused'); },
          recheckInjectPermission: async () => {
            calls.permissionRecheck += 1;
            return permissionOk();
          },
        },
        preflight: {
          check: async () => { calls.preflight += 1; },
        },
        nowMs: () => Date.now(),
        minLeaseValidityMs: 5_000,
        minPermissionValidityMs: 5_000,
        preflightMaxAgeMs: 5_000,
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.reasonCode,
      `admission_grant_binding_mismatch:${fields.join(',')}`);
    // Grant check precedes every awaited gate step: ordering kept.
    assert.deepEqual(calls, { pool: 0, preflight: 0, permissionRecheck: 0 });
  }
});
