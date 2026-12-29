'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Sidecar } = require('../dist/sidecar');
const { parseRegistration } = require('../dist/registration');
const { redactedHealth } = require('../dist/health');
const {
  tmpDir, registration, binding, provisionJournal, poolOk, permissionOk,
  admissionGranted, preflightOk,
} = require('./helpers.cjs');

function setup(t, overrides = {}) {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  t.after(() => journal.close());
  const calls = { pool: 0, admission: 0, submit: 0, canonical: [] };
  const deps = {
    registration: parseRegistration(registration()),
    journal,
    pool: {
      check: async (req) => {
        calls.pool += 1;
        return poolOk(req);
      },
    },
    admission: {
      requestAdmission: async (req) => {
        calls.admission += 1;
        assert.ok(req.binding.commandId.startsWith('cmd-'));
        // Admission carries the journal anchor after intent_prepared.
        assert.equal(req.journalAnchor.journalId, journal.journalId);
        assert.equal(req.journalAnchor.lastSeq, journal.lastSeq);
        // Server projection: no local home/thread fields ever sent.
        assert.equal(req.binding.homeRef, undefined);
        assert.equal(req.binding.homeIdentityLocal, undefined);
        assert.equal(req.binding.providerThreadRef, undefined);
        assert.equal(req.binding.accountHomeIdentity, 'acct-home-a');
        return admissionGranted(req);
      },
      recheckInjectPermission: async (req) => {
        calls.permissionRecheck = (calls.permissionRecheck ?? 0) + 1;
        assert.equal(req.admissionId, 'adm-1');
        assert.equal(req.binding.homeIdentityLocal, undefined);
        return permissionOk();
      },
    },
    preflight: { check: async (req) => preflightOk(req) },
    route: {
      submit: async (permit, b) => {
        calls.submit += 1;
        permit.consume(b, Date.now());
        // inject_started must already be durable + anchored before submit.
        const records = journal.allRecords;
        assert.equal(records[records.length - 1].transition, 'inject_started');
        assert.equal(journal.continuityAnchor.lastSeq, journal.lastSeq);
        return { outcome: 'delivered_evidence', evidenceId: 'ev-1', receiptRef: 'rc-1' };
      },
    },
    canonical: {
      confirm: async (req) => {
        calls.canonical.push(req);
        assert.equal(req.journalAnchor.journalId, journal.journalId);
        assert.equal(req.journalAnchor.lastSeq, journal.lastSeq);
        return 'canonical';
      },
    },
    ...overrides,
  };
  return { journal, calls, sidecar: new Sidecar(deps), deps };
}

function transitions(journal) {
  return journal.allRecords.map((r) => r.transition);
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => { resolve = res; });
  return { promise, resolve };
}

test('happy path follows locked order: canonical before settled', async (t) => {
  const { journal, calls, sidecar } = setup(t);
  const result = await sidecar.runAttempt(binding());
  assert.deepEqual(result, { status: 'settled', disposition: 'delivered' });
  assert.deepEqual(transitions(journal), [
    'journal_initialized', 'intent_prepared', 'admission_granted',
    'inject_started', 'outcome_recorded', 'canonical_confirmed', 'settled',
  ]);
  assert.equal(calls.submit, 1);
  assert.equal(calls.canonical.length, 1);
  assert.equal(calls.canonical[0].disposition, 'delivered');
  assert.equal(calls.canonical[0].evidenceId, 'ev-1');
  assert.ok(calls.pool >= 2, 'pool checked before intent and before inject');
});

test('pool denied: no intent, no admission, no submit, no canonical', async (t) => {
  const { journal, calls, sidecar } = setup(t, {
    pool: { check: async (req) => ({ kind: 'denied', registrationId: req.registrationId, homeRef: req.homeRef, reasonCode: 'leased' }) },
  });
  await assert.rejects(sidecar.runAttempt(binding()), (e) => e.code === 'pool_lease_denied');
  assert.deepEqual(transitions(journal), ['journal_initialized']);
  assert.equal(calls.admission, 0);
  assert.equal(calls.submit, 0);
  assert.equal(calls.canonical.length, 0);
});

test('admission unknown: hold, no submit, no second commandId', async (t) => {
  const { journal, calls, sidecar } = setup(t, {
    admission: { requestAdmission: async () => ({ kind: 'unknown', reasonCode: 'timeout' }) },
  });
  const result = await sidecar.runAttempt(binding());
  assert.deepEqual(result, { status: 'hold_unknown' });
  assert.equal(calls.submit, 0);
  assert.deepEqual(transitions(journal), [
    'journal_initialized', 'intent_prepared', 'admission_unknown',
  ]);
  await assert.rejects(
    sidecar.runAttempt(binding()),
    (e) => e.code === 'attempt_already_journaled',
  );
});

test('J1: admission denied settles only after canonical confirmation', async (t) => {
  let verdict = 'unknown';
  const { journal, calls, sidecar } = setup(t, {
    admission: { requestAdmission: async () => ({ kind: 'denied', reasonCode: 'in_doubt_hold' }) },
    canonical: {
      confirm: async (req) => { calls.canonical.push(req); return verdict; },
    },
  });
  const result = await sidecar.runAttempt(binding());
  assert.deepEqual(result, {
    status: 'canonical_pending', disposition: 'failed_before_effect',
  });
  assert.equal(calls.submit, 0);
  assert.ok(!transitions(journal).includes('settled'));
  assert.equal(calls.canonical[0].reasonCode, 'admission_denied');
  // Lane stays blocked while canonical confirmation is pending.
  await assert.rejects(
    sidecar.runAttempt(binding({ commandId: 'cmd-2', attemptId: 'att-2' })),
    (e) => e.code === 'lane_blocked_open_attempt',
  );
  verdict = 'canonical';
  assert.deepEqual(await sidecar.resumeCanonical('cmd-1'), {
    status: 'settled', disposition: 'failed_before_effect',
  });
  assert.deepEqual(transitions(journal).slice(-2),
    ['canonical_confirmed', 'settled']);
});

test('J1: pool lease lost abort settles only after canonical', async (t) => {
  let checks = 0;
  let verdict = 'unknown';
  const { journal, calls, sidecar } = setup(t, {
    pool: {
      check: async (req) => {
        checks += 1;
        return checks === 1
          ? poolOk(req)
          : { kind: 'denied', registrationId: req.registrationId, homeRef: req.homeRef, reasonCode: 'revoked' };
      },
    },
    canonical: {
      confirm: async (req) => { calls.canonical.push(req); return verdict; },
    },
  });
  const result = await sidecar.runAttempt(binding());
  assert.deepEqual(result, {
    status: 'canonical_pending', disposition: 'aborted_before_effect',
  });
  assert.equal(calls.submit, 0);
  assert.ok(!transitions(journal).includes('inject_started'));
  assert.ok(!transitions(journal).includes('settled'));
  verdict = 'canonical';
  assert.deepEqual(await sidecar.resumeCanonical('cmd-1'), {
    status: 'settled', disposition: 'aborted_before_effect',
  });
});

test('J1: deferred/failed outcomes pend on canonical, resume settles', async (t) => {
  for (const [outcome, disposition] of [
    ['waiting_before_accept', 'deferred'],
    ['refused_before_accept', 'failed_before_effect'],
  ]) {
    let confirms = 0;
    const { journal, calls, sidecar } = setup(t, {
      route: {
        submit: async () => { calls.submit += 1; return { outcome }; },
      },
      canonical: {
        confirm: async (req) => {
          confirms += 1;
          calls.canonical.push(req);
          if (confirms === 1) throw new Error('server unreachable');
          return 'canonical';
        },
      },
    });
    const result = await sidecar.runAttempt(binding());
    assert.deepEqual(result, { status: 'canonical_pending', disposition });
    assert.ok(!transitions(journal).includes('settled'), outcome);
    assert.equal(calls.canonical[0].disposition, disposition);
    assert.equal(calls.canonical[0].outcome, outcome);
    await assert.rejects(
      sidecar.runAttempt(binding({ commandId: 'cmd-2', attemptId: 'att-2' })),
      (e) => e.code === 'lane_blocked_open_attempt',
    );
    assert.deepEqual(await sidecar.resumeCanonical('cmd-1'),
      { status: 'settled', disposition });
    assert.equal(calls.submit, 1, 'resume never resubmits');
    assert.equal(confirms, 2);
    assert.deepEqual(transitions(journal).slice(-2),
      ['canonical_confirmed', 'settled']);
  }
});

test('ambiguous outcome becomes in_doubt and blocks the lane', async (t) => {
  const { journal, calls, sidecar } = setup(t, {
    route: { submit: async () => { calls.submit += 1; return { outcome: 'ambiguous' }; } },
  });
  const result = await sidecar.runAttempt(binding());
  assert.deepEqual(result, { status: 'in_doubt' });
  assert.deepEqual(transitions(journal).slice(-2), ['outcome_recorded', 'in_doubt']);
  assert.equal(calls.canonical.length, 0, 'in_doubt is never settled/ACKed');
  await assert.rejects(
    sidecar.runAttempt(binding({ commandId: 'cmd-2', attemptId: 'att-2' })),
    (e) => e.code === 'lane_blocked_in_doubt',
  );
  assert.equal(calls.submit, 1, 'never reinjected');
});

test('submit exception and evidence-less delivery are ambiguous', async (t) => {
  const a = setup(t, {
    route: { submit: async () => { throw new Error('disconnect'); } },
  });
  assert.deepEqual(await a.sidecar.runAttempt(binding()), { status: 'in_doubt' });

  const b = setup(t, {
    route: { submit: async () => ({ outcome: 'delivered_evidence' }) },
  });
  assert.deepEqual(await b.sidecar.runAttempt(binding()), { status: 'in_doubt' });
});

test('J1: delivered canonical retry reuses evidenceId, never resubmits', async (t) => {
  let confirms = 0;
  const { calls, sidecar } = setup(t, {
    canonical: {
      confirm: async (req) => {
        confirms += 1;
        calls.canonical.push(req);
        return confirms === 1 ? 'unknown' : 'canonical';
      },
    },
  });
  assert.deepEqual(await sidecar.runAttempt(binding()), {
    status: 'canonical_pending', disposition: 'delivered',
  });
  assert.deepEqual(await sidecar.resumeCanonical('cmd-1'),
    { status: 'settled', disposition: 'delivered' });
  assert.deepEqual(calls.canonical.map((r) => r.evidenceId), ['ev-1', 'ev-1']);
  assert.equal(calls.submit, 1);
  // Settled resume is idempotent for a caller that lost the response.
  assert.deepEqual(await sidecar.resumeEvidence('cmd-1'),
    { status: 'settled', disposition: 'delivered' });
  assert.equal(confirms, 2, 'no extra confirmation after settled');
});

test('canonical_confirmed without settled resumes without re-confirming', async (t) => {
  const { journal, calls, sidecar } = setup(t);
  const b = binding();
  journal.append('intent_prepared', b, 'cmd-1');
  journal.append('admission_granted', b, 'cmd-1');
  journal.append('inject_started', b, 'cmd-1');
  journal.append('outcome_recorded', b, 'cmd-1', {
    outcome: 'delivered_evidence', evidenceId: 'ev-1', receiptRef: 'rc-1',
  });
  journal.append('canonical_confirmed', b, 'cmd-1', {
    disposition: 'delivered', evidenceId: 'ev-1',
  });
  // Crash here: confirmation durable, settled not yet written.
  assert.deepEqual(await sidecar.resumeCanonical('cmd-1'),
    { status: 'settled', disposition: 'delivered' });
  assert.equal(calls.canonical.length, 0);
  assert.equal(calls.submit, 0);
  assert.equal(transitions(journal).at(-1), 'settled');
});

test('X1: concurrent same command coalesces to exactly one submit', async (t) => {
  const gate = deferred();
  const { journal, calls, sidecar } = setup(t, {
    route: {
      submit: async (permit, b) => {
        calls.submit += 1;
        permit.consume(b, Date.now());
        await gate.promise;
        return { outcome: 'delivered_evidence', evidenceId: 'ev-1', receiptRef: 'rc-1' };
      },
    },
  });
  const p1 = sidecar.runAttempt(binding());
  const p2 = sidecar.runAttempt(binding());
  const conflict = sidecar.runAttempt(binding({ payloadDigest: 'sha256:other' }));
  await assert.rejects(conflict, (e) => e.code === 'command_id_conflict');
  gate.resolve();
  assert.deepEqual(await p1, { status: 'settled', disposition: 'delivered' });
  assert.deepEqual(await p2, { status: 'settled', disposition: 'delivered' });
  assert.equal(calls.admission, 1);
  assert.equal(calls.submit, 1, 'exactly one submit for two concurrent calls');
  assert.equal(calls.canonical.length, 1);
  assert.equal(transitions(journal).filter((x) => x === 'intent_prepared').length, 1);
  assert.equal(transitions(journal).filter((x) => x === 'inject_started').length, 1);
  assert.equal(transitions(journal).filter((x) => x === 'settled').length, 1);
});

test('X1: two Sidecar instances sharing one journal cannot race', async (t) => {
  const gate = deferred();
  const { calls, sidecar, deps } = setup(t, {
    route: {
      submit: async (permit, b) => {
        calls.submit += 1;
        permit.consume(b, Date.now());
        await gate.promise;
        return { outcome: 'delivered_evidence', evidenceId: 'ev-1', receiptRef: 'rc-1' };
      },
    },
  });
  const other = new Sidecar(deps);
  const p1 = sidecar.runAttempt(binding());
  const p2 = other.runAttempt(binding());
  gate.resolve();
  assert.equal((await p1).status, 'settled');
  assert.equal((await p2).status, 'settled');
  assert.equal(calls.submit, 1);
  assert.equal(calls.admission, 1);
});

test('X1: concurrent different commands serialize on the lane', async (t) => {
  const gate = deferred();
  const { journal, calls, sidecar } = setup(t, {
    admission: {
      requestAdmission: async (req) => { calls.admission += 1; return admissionGranted(req); },
      recheckInjectPermission: async () => permissionOk(),
    },
    route: {
      submit: async (permit, b) => {
        permit.consume(b, Date.now());
        calls.submit += 1;
        if (b.commandId === 'cmd-1') await gate.promise;
        return {
          outcome: 'delivered_evidence',
          evidenceId: `ev-${b.commandId}`, receiptRef: 'rc',
        };
      },
    },
  });
  const p1 = sidecar.runAttempt(binding());
  const p2 = sidecar.runAttempt(
    binding({ commandId: 'cmd-2', attemptId: 'att-2', messageId: 'msg-2' }));
  // Let cmd-1 reach submit; cmd-2 must not have started admission/submit.
  await new Promise((res) => setImmediate(res));
  assert.equal(calls.submit, 1);
  assert.equal(calls.admission, 1);
  gate.resolve();
  assert.equal((await p1).status, 'settled');
  assert.equal((await p2).status, 'settled');
  assert.equal(calls.submit, 2);
  const records = journal.allRecords;
  const settled1 = records.findIndex(
    (r) => r.transition === 'settled' && r.commandId === 'cmd-1');
  const intent2 = records.findIndex(
    (r) => r.transition === 'intent_prepared' && r.commandId === 'cmd-2');
  assert.ok(settled1 < intent2, 'cmd-2 intent only after cmd-1 settled');
});

test('X1: concurrent resumeCanonical settles exactly once', async (t) => {
  let confirms = 0;
  const { journal, calls, sidecar } = setup(t, {
    canonical: {
      confirm: async (req) => {
        confirms += 1;
        calls.canonical.push(req);
        return confirms === 1 ? 'unknown' : 'canonical';
      },
    },
  });
  assert.equal((await sidecar.runAttempt(binding())).status, 'canonical_pending');
  const [r1, r2] = await Promise.all([
    sidecar.resumeCanonical('cmd-1'),
    sidecar.resumeCanonical('cmd-1'),
  ]);
  assert.deepEqual(r1, { status: 'settled', disposition: 'delivered' });
  assert.deepEqual(r2, { status: 'settled', disposition: 'delivered' });
  assert.equal(confirms, 2, 'one pending + one successful confirmation');
  assert.equal(calls.submit, 1);
  assert.equal(transitions(journal).filter((x) => x === 'settled').length, 1);
});

test('reconcile exact receipt passes canonical gate before settled', async (t) => {
  let verdict = 'unknown';
  const { journal, calls, sidecar } = setup(t, {
    route: { submit: async () => ({ outcome: 'ambiguous' }) },
    canonical: {
      confirm: async (req) => { calls.canonical.push(req); return verdict; },
    },
  });
  await sidecar.runAttempt(binding());
  await assert.rejects(
    sidecar.reconcileInDoubt('cmd-1',
      { kind: 'proven_not_injected', serverConfirmed: true }),
    (e) => e.code === 'reconcile_not_proven',
  );
  const pending = await sidecar.reconcileInDoubt('cmd-1',
    { kind: 'exact_receipt', evidenceId: 'ev-9', receiptRef: 'rc-9' });
  assert.deepEqual(pending, { status: 'canonical_pending', disposition: 'delivered' });
  assert.ok(!transitions(journal).includes('settled'));
  verdict = 'canonical';
  assert.deepEqual(await sidecar.resumeCanonical('cmd-1'),
    { status: 'settled', disposition: 'delivered' });
  assert.deepEqual(transitions(journal).slice(-4), [
    'outcome_recorded', 'reconciled_delivered', 'canonical_confirmed', 'settled',
  ]);
  // Idempotent reconcile retry: same proof, no new records/confirmation.
  const before = journal.allRecords.length;
  assert.deepEqual(
    await sidecar.reconcileInDoubt('cmd-1',
      { kind: 'exact_receipt', evidenceId: 'ev-9', receiptRef: 'rc-9' }),
    { status: 'settled', disposition: 'delivered' },
  );
  assert.equal(journal.allRecords.length, before);
  // Lane is free again for a new attempt.
  const next = await sidecar.runAttempt(
    binding({ commandId: 'cmd-2', attemptId: 'att-2', messageId: 'msg-2' }));
  assert.equal(next.status, 'in_doubt'); // route still ambiguous, but it ran
});

test('reconcile proven-not-injected passes canonical gate', async (t) => {
  let verdict = 'unknown';
  const { journal, calls, sidecar } = setup(t, {
    admission: { requestAdmission: async () => ({ kind: 'unknown', reasonCode: 'timeout' }) },
    canonical: {
      confirm: async (req) => { calls.canonical.push(req); return verdict; },
    },
  });
  assert.deepEqual(await sidecar.runAttempt(binding()), { status: 'hold_unknown' });
  const pending = await sidecar.reconcileInDoubt('cmd-1',
    { kind: 'proven_not_injected', serverConfirmed: true });
  assert.deepEqual(pending, {
    status: 'canonical_pending', disposition: 'reconciled_not_injected',
  });
  assert.equal(calls.submit, 0);
  assert.ok(!transitions(journal).includes('settled'));
  verdict = 'canonical';
  assert.deepEqual(await sidecar.resumeCanonical('cmd-1'), {
    status: 'settled', disposition: 'reconciled_not_injected',
  });
});

test('disabled registration and binding mismatch refuse before journal', async (t) => {
  const { journal, sidecar, deps } = setup(t);
  await assert.rejects(
    sidecar.runAttempt(binding({ providerThreadRef: 'thread-other' })),
    (e) => e.code === 'binding_mismatch',
  );
  const disabled = new Sidecar({
    ...deps,
    registration: parseRegistration(registration({ enabled: false })),
  });
  await assert.rejects(
    disabled.runAttempt(binding()),
    (e) => e.code === 'registration_disabled',
  );
  assert.deepEqual(transitions(journal), ['journal_initialized']);
});

test('health is redacted and reports canonical pending', async (t) => {
  const { journal, sidecar, deps } = setup(t, {
    route: { submit: async () => ({ outcome: 'ambiguous' }) },
  });
  await sidecar.runAttempt(binding());
  const health = redactedHealth({
    registration: deps.registration,
    journal,
    poolLeaseVerdict: 'ok',
    observedProviderVersionPin: deps.registration.providerVersionPin,
    nowMs: Date.now(),
  });
  assert.equal(health.ready, false);
  assert.deepEqual(health.reasonCodes, ['lane_blocked_in_doubt']);
  assert.equal(health.attemptsInDoubt, 1);
  assert.equal(health.attemptsAwaitingCanonical, 0);
  const serialized = JSON.stringify(health);
  for (const forbidden of ['thread-a', 'deadbeef', 'recipient-a', 'codex-home-a', 'cmd-1']) {
    assert.ok(!serialized.includes(forbidden), `health leaked ${forbidden}`);
  }

  const pendingSetup = setup(t, {
    canonical: { confirm: async () => 'unknown' },
  });
  await pendingSetup.sidecar.runAttempt(binding());
  const pendingHealth = redactedHealth({
    registration: pendingSetup.deps.registration,
    journal: pendingSetup.journal,
    poolLeaseVerdict: 'ok',
    observedProviderVersionPin: pendingSetup.deps.registration.providerVersionPin,
    nowMs: Date.now(),
  });
  assert.equal(pendingHealth.attemptsAwaitingCanonical, 1);
  assert.deepEqual(pendingHealth.reasonCodes, ['canonical_confirmation_pending']);
});

test('F-08 regression: malformed grant holds, never throws or injects', async (t) => {
  // A grant missing injectPermission used to throw TypeError out of
  // runAttempt after intent_prepared; missing admittedAtMs or
  // idempotentReplay used to journal and inject. Every structural
  // defect must now hold as admission_unknown with zero submits.
  const variants = [
    ['injectPermission missing', (g) => { delete g.injectPermission; }],
    ['admittedAtMs missing', (g) => { delete g.admittedAtMs; }],
    ['admittedAtMs NaN', (g) => { g.admittedAtMs = NaN; }],
    ['idempotentReplay missing', (g) => { delete g.idempotentReplay; }],
    ['admissionId empty', (g) => { g.admissionId = ''; }],
    ['permission.allowed missing', (g) => { delete g.injectPermission.allowed; }],
    ['permission.checkedAtMs missing', (g) => {
      delete g.injectPermission.checkedAtMs;
    }],
    ['allowed with validUntilMs null', (g) => {
      g.injectPermission.validUntilMs = null;
    }],
    ['denied without denialCode', (g) => {
      g.injectPermission = {
        allowed: false, checkedAtMs: Date.now(), validUntilMs: null,
      };
    }],
  ];
  for (const [label, mutate] of variants) {
    const { journal, calls, sidecar } = setup(t, {
      admission: {
        requestAdmission: async (req) => {
          const result = admissionGranted(req);
          mutate(result.grant);
          return result;
        },
        recheckInjectPermission: async () => permissionOk(),
      },
    });
    assert.deepEqual(
      await sidecar.runAttempt(binding()), { status: 'hold_unknown' }, label);
    assert.equal(calls.submit, 0, label);
    assert.deepEqual(transitions(journal), [
      'journal_initialized', 'intent_prepared', 'admission_unknown',
    ], label);
    const hold = journal.allRecords[journal.allRecords.length - 1];
    assert.equal(hold.detail.reasonCode, 'admission_grant_malformed', label);
  }
});

test('F-08: grant binding mismatch reason names the fields', async (t) => {
  const { journal, calls, sidecar } = setup(t, {
    admission: {
      requestAdmission: async (req) => {
        const result = admissionGranted(req);
        delete result.grant.binding.messageId;
        result.grant.binding.homeRef = 'codex-home-a';
        return result;
      },
      recheckInjectPermission: async () => permissionOk(),
    },
  });
  assert.deepEqual(
    await sidecar.runAttempt(binding()), { status: 'hold_unknown' });
  assert.equal(calls.submit, 0);
  const hold = journal.allRecords[journal.allRecords.length - 1];
  assert.equal(
    hold.detail.reasonCode,
    'admission_grant_binding_mismatch:messageId,homeRef');
});
