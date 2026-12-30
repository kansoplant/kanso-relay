'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
// P6/P7 qualification evidence validators (plan v3 mục 3).
// Simulated bundles only: a passing bundle here proves the evidence
// contract, never Windows durability or a real successor binding.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateSuccessorBindingEvidence, validateWindowsDurabilityEvidence,
  REQUIRED_GUARD_CASES, REQUIRED_LOCK_CASES, REQUIRED_ORDERING_CASES,
  REQUIRED_CRASH_CASES, POWER_LOSS_CASES, REQUIRED_CASE_REASONS,
} = require('../dist/index.js');

const NOW = 1_800_000_000_000;
const digest = (ch) => `sha256:${ch.repeat(64)}`;

const successorExpectation = {
  approvalId: 'approval-gate0-1',
  recipientId: 'recipient-coordinator',
  nodeId: 'node-successor-1',
  registrationId: 'reg-successor-1',
  registrationGeneration: 1,
  sessionGeneration: 3,
  homeIdentityDigest: digest('a'),
  threadRefDigest: digest('b'),
  workspaceRefDigest: digest('c'),
  sessionRefDigest: digest('d'),
  model: 'model-x',
  policyDigest: digest('e'),
  providerVersionPin: 'pin-1',
  routeKind: 'app_server',
  predecessorRegistrationId: 'reg-predecessor-tk7',
  predecessorNodeId: 'node-predecessor-tk7',
};

function successorEvidence() {
  const e = successorExpectation;
  return {
    schemaVersion: 1,
    kind: 'gate0_successor_binding_evidence',
    approval: {
      approvalId: e.approvalId, scope: 'gate0_successor_binding',
      recipientId: e.recipientId, registrationId: e.registrationId,
      sessionRefDigest: e.sessionRefDigest, expiresAt: NOW + 3_600_000,
    },
    binding: {
      nodeId: e.nodeId, registrationId: e.registrationId,
      registrationGeneration: 1, recipientId: e.recipientId,
      providerKind: 'codex', routeKind: 'app_server',
      routeState: 'legacy', daemonState: 'disabled',
      sessionGeneration: 3, homeIdentityDigest: e.homeIdentityDigest,
      threadRefDigest: e.threadRefDigest,
      workspaceRefDigest: e.workspaceRefDigest,
      sessionRefDigest: e.sessionRefDigest, model: e.model,
      policyDigest: e.policyDigest,
      providerVersionPin: e.providerVersionPin,
    },
    credential: {
      provenance: 'fresh_provisioned', tokenRef: 'token-ref:node-successor-1',
      predecessorTokenReused: false,
      predecessorRegistrationReused: false,
      predecessorLeaseReused: false, inheritedFrom: null,
    },
    ownResourceVerification: {
      method: 'own_resource_metadata', verifiedAt: NOW - 60_000,
      nodeId: e.nodeId, registrationId: e.registrationId,
      registrationGeneration: 1, recipientId: e.recipientId,
      sessionGeneration: 3, routeState: 'legacy',
      daemonState: 'disabled', result: 'match',
    },
  };
}

const checkSuccessor = (evidence) => validateSuccessorBindingEvidence(
  evidence, successorExpectation, { nowMs: NOW });

test('P7: exact fresh successor evidence passes with a digest', () => {
  const verdict = checkSuccessor(successorEvidence());
  assert.equal(verdict.ok, true, verdict.reasonCodes.join(','));
  assert.match(verdict.evidenceDigest, /^sha256:[0-9a-f]{64}$/);
});

test('P7: predecessor inheritance in any form is refused', () => {
  for (const mutate of [
    (e) => { e.credential.predecessorTokenReused = true; },
    (e) => { e.credential.predecessorRegistrationReused = true; },
    (e) => { e.credential.predecessorLeaseReused = true; },
    (e) => { e.credential.inheritedFrom = 'reg-predecessor-tk7'; },
    (e) => { e.credential.provenance = 'copied_from_predecessor'; },
    (e) => {
      e.binding.registrationId = 'reg-predecessor-tk7';
      e.approval.registrationId = 'reg-predecessor-tk7';
      e.ownResourceVerification.registrationId = 'reg-predecessor-tk7';
    },
  ]) {
    const evidence = successorEvidence();
    mutate(evidence);
    assert.equal(checkSuccessor(evidence).ok, false);
  }
});

test('P7: stale verification, live route/daemon, expired approval refuse', () => {
  const stale = successorEvidence();
  stale.ownResourceVerification.verifiedAt = NOW - 16 * 60_000;
  assert.ok(checkSuccessor(stale).reasonCodes
    .includes('own_resource_verification_stale'));

  const live = successorEvidence();
  live.binding.routeState = 'admission_required';
  live.binding.daemonState = 'enabled';
  const liveVerdict = checkSuccessor(live);
  assert.ok(liveVerdict.reasonCodes.includes('route_not_legacy'));
  assert.ok(liveVerdict.reasonCodes.includes('daemon_not_disabled'));

  const expired = successorEvidence();
  expired.approval.expiresAt = NOW - 1;
  assert.ok(checkSuccessor(expired).reasonCodes
    .includes('approval_expired_or_invalid'));
});

test('P7: wrong session/home/thread/model/policy and leaks refuse', () => {
  for (const mutate of [
    (e) => { e.binding.sessionRefDigest = digest('f'); },
    (e) => { e.binding.homeIdentityDigest = digest('f'); },
    (e) => { e.binding.threadRefDigest = digest('f'); },
    (e) => { e.binding.model = 'model-y'; },
    (e) => { e.binding.policyDigest = digest('f'); },
    (e) => { e.credential.token = 'should-never-appear'; },
    (e) => { e.binding.workspaceRefDigest = 'C:\\Users\\x\\repo'; },
    (e) => { e.extra = true; },
  ]) {
    const evidence = successorEvidence();
    mutate(evidence);
    assert.equal(checkSuccessor(evidence).ok, false);
  }
});

// ---- P6 ----

const windowsExpectation = {
  registrationId: 'reg-successor-1',
  registrationGeneration: 1,
  daemonBuildDigest: digest('1'),
  configDigest: digest('2'),
  nativeArtifactSha256: digest('3'),
};

const passCases = (ids) => ids.map((caseId) => ({
  caseId, result: 'pass',
  observedReasonCode: REQUIRED_CASE_REASONS[caseId],
  evidenceDigest: digest('9'),
}));

function windowsEvidence() {
  return {
    schemaVersion: 1,
    kind: 'windows_durability_qualification_evidence',
    environment: {
      platform: 'win32', windowsBuild: 'build-26100', filesystem: 'NTFS',
      storageScopeDigest: digest('4'),
      serviceAccountSidDigest: digest('5'),
      runtimeAdmin: false, provisioningSeparate: true,
      syntheticDataOnly: true,
      registrationId: 'reg-successor-1', registrationGeneration: 1,
      daemonBuildDigest: digest('1'), configDigest: digest('2'),
      nativeArtifact: {
        name: 'kanso-native-durability', sha256: digest('3'),
        provenanceRef: 'provenance-ref-1', linked: true,
      },
    },
    layout: {
      stateDirDigest: digest('6'), journalDirDigest: digest('7'),
      anchorDirDigest: digest('8'), outsideProjectRepo: true,
    },
    guardCases: passCases(REQUIRED_GUARD_CASES),
    lockCases: passCases(REQUIRED_LOCK_CASES),
    orderingCases: passCases(REQUIRED_ORDERING_CASES),
    crashCases: Object.entries(REQUIRED_CRASH_CASES)
      .map(([caseId, classification]) => ({
        caseId, result: 'pass', classification,
        recordedIntentKept: caseId !== 'journal_before_append',
        freshSubmitAllowed: false,
        serverContinuityChecked: true,
        evidenceDigest: digest('9'),
      })),
    powerLossClaim: 'not_claimed',
    powerLossCases: [],
    completedAt: NOW - 60_000,
  };
}

const checkWindows = (evidence) => validateWindowsDurabilityEvidence(
  evidence, windowsExpectation, { nowMs: NOW });

test('P6: complete bundle qualifies process-kill only, scoped', () => {
  const verdict = checkWindows(windowsEvidence());
  assert.equal(verdict.ok, true, verdict.reasonCodes.join(','));
  assert.equal(verdict.processKillRecovery, 'qualified_scoped');
  assert.equal(verdict.powerLossDurability, 'not_claimed');
});

test('P6: missing/failed/duplicate guard, lock or ordering case refuses', () => {
  const missing = windowsEvidence();
  missing.guardCases = missing.guardCases
    .filter((c) => c.caseId !== 'acl_wrong_owner_sid_refused');
  assert.equal(checkWindows(missing).ok, false);

  const failed = windowsEvidence();
  failed.lockCases[0].result = 'fail';
  assert.equal(checkWindows(failed).ok, false);

  const duplicate = windowsEvidence();
  duplicate.orderingCases.push({ ...duplicate.orderingCases[0] });
  assert.equal(checkWindows(duplicate).ok, false);
});

test('P6: every crash boundary required, no fresh submit ever', () => {
  for (const boundary of [
    'journal_append_partial', 'admission_granted_before_submit',
    'submit_started_outcome_unknown',
    'evidence_recorded_before_canonical', 'ack_sent_outcome_unknown',
    'anchor_publish_outcome_unknown',
  ]) {
    const evidence = windowsEvidence();
    evidence.crashCases = evidence.crashCases
      .filter((c) => c.caseId !== boundary);
    assert.equal(checkWindows(evidence).ok, false, boundary);
  }
  const fresh = windowsEvidence();
  fresh.crashCases.find((c) => c.caseId === 'submit_started_outcome_unknown')
    .freshSubmitAllowed = true;
  assert.equal(checkWindows(fresh).ok, false);

  const wrongClass = windowsEvidence();
  wrongClass.crashCases
    .find((c) => c.caseId === 'ack_sent_outcome_unknown')
    .classification = 'delivered';
  assert.equal(checkWindows(wrongClass).ok, false);

  const noContinuity = windowsEvidence();
  noContinuity.crashCases
    .find((c) => c.caseId === 'journal_before_append')
    .serverContinuityChecked = false;
  assert.equal(checkWindows(noContinuity).ok, false);
});

test('P6: power-loss claim needs its scoped cases, never inferred', () => {
  const overclaimed = windowsEvidence();
  overclaimed.powerLossClaim = 'qualified_scoped';
  const verdict = checkWindows(overclaimed);
  assert.equal(verdict.ok, false);
  assert.equal(verdict.powerLossDurability, 'not_claimed');

  const qualified = windowsEvidence();
  qualified.powerLossClaim = 'qualified_scoped';
  qualified.powerLossCases = passCases(POWER_LOSS_CASES);
  const qualifiedVerdict = checkWindows(qualified);
  assert.equal(qualifiedVerdict.ok, true,
    qualifiedVerdict.reasonCodes.join(','));
  assert.equal(qualifiedVerdict.powerLossDurability, 'qualified_scoped');
});

test('P6: wrong build/native/registration, admin, real data refuse', () => {
  for (const mutate of [
    (e) => { e.environment.nativeArtifact.sha256 = digest('f'); },
    (e) => { e.environment.nativeArtifact.linked = false; },
    (e) => { e.environment.daemonBuildDigest = digest('f'); },
    (e) => { e.environment.registrationId = 'reg-predecessor-tk7'; },
    (e) => { e.environment.runtimeAdmin = true; },
    (e) => { e.environment.syntheticDataOnly = false; },
    (e) => { e.environment.filesystem = 'FAT32'; },
    (e) => { e.layout.anchorDirDigest = e.layout.journalDirDigest; },
    (e) => { e.layout.outsideProjectRepo = false; },
    (e) => { e.completedAt = NOW - 8 * 24 * 60 * 60_000; },
  ]) {
    const evidence = windowsEvidence();
    mutate(evidence);
    assert.equal(checkWindows(evidence).ok, false);
  }
});

test('P6/P7: non-finite nowMs/max-age fail closed, never pass stale', () => {
  for (const nowMs of [NaN, Infinity, -Infinity, 0, -1]) {
    const verdict = validateSuccessorBindingEvidence(
      successorEvidence(), successorExpectation, { nowMs });
    assert.equal(verdict.ok, false, String(nowMs));
    assert.ok(verdict.reasonCodes.includes('now_ms_invalid'));
    assert.equal(verdict.failureKind, 'schema');
  }
  for (const maxAgeMs of [NaN, Infinity, -1]) {
    const stale = windowsEvidence();
    stale.completedAt = NOW - 365 * 24 * 60 * 60_000;
    const verdict = validateWindowsDurabilityEvidence(
      stale, windowsExpectation, { nowMs: NOW, maxAgeMs });
    assert.equal(verdict.ok, false, String(maxAgeMs));
    assert.ok(verdict.reasonCodes.includes('max_age_invalid'));
  }
  const staleVerify = successorEvidence();
  staleVerify.ownResourceVerification.verifiedAt = NOW - 60 * 60_000;
  const verdict = validateSuccessorBindingEvidence(
    staleVerify, successorExpectation,
    { nowMs: NOW, maxVerificationAgeMs: Infinity });
  assert.equal(verdict.ok, false);
  assert.ok(verdict.reasonCodes.includes('max_age_invalid'));
});

test('P7: tokenRef needs its namespace, credential shapes refuse', () => {
  for (const tokenRef of [
    'node-successor-1',
    'kv_simulatedcredentialvalue',
    'token-ref:kv_simulatedcredentialvalue',
    'ghp_simulatedcredentialvalue',
    'sk-simulatedcredentialvalue',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signaturepart',
    'a'.repeat(64),
    'Bearer simulatedcredentialvalue',
  ]) {
    const evidence = successorEvidence();
    evidence.credential.tokenRef = tokenRef;
    assert.equal(checkSuccessor(evidence).ok, false, tokenRef);
  }
  const shaped = successorEvidence();
  shaped.credential.tokenRef = 'kv_simulatedcredentialvalue';
  assert.ok(checkSuccessor(shaped).reasonCodes
    .includes('token_ref_credential_shaped'));
  const bare = successorEvidence();
  bare.credential.tokenRef = 'node-successor-1';
  assert.ok(checkSuccessor(bare).reasonCodes
    .includes('token_ref_not_namespaced_reference'));
});

test('P6/P7: issued credential full format in refs refuses, no echo', () => {
  // Exact issued format (kr_/kn_/kv_ + 64 hex), dummy pattern only.
  for (const prefix of ['kr', 'kn', 'kv']) {
    const dummy = `${prefix}_${'a1'.repeat(32)}`;

    const provenance = windowsEvidence();
    provenance.environment.nativeArtifact.provenanceRef = dummy;
    const verdict = checkWindows(provenance);
    assert.equal(verdict.ok, false, prefix);
    assert.equal(verdict.processKillRecovery, 'not_qualified');
    assert.ok(verdict.reasonCodes
      .includes('evidence_contains_path_or_credential'));
    assert.ok(verdict.reasonCodes.includes('native_provenance_invalid'));
    assert.ok(!JSON.stringify(verdict).includes(dummy));

    const embedded = windowsEvidence();
    embedded.environment.windowsBuild = `build-${dummy}`;
    const embeddedVerdict = checkWindows(embedded);
    assert.equal(embeddedVerdict.ok, false, prefix);
    assert.ok(!JSON.stringify(embeddedVerdict).includes(dummy));

    for (const tokenRef of [dummy, `token-ref:${dummy}`]) {
      const successor = successorEvidence();
      successor.credential.tokenRef = tokenRef;
      const successorVerdict = checkSuccessor(successor);
      assert.equal(successorVerdict.ok, false, prefix);
      assert.ok(!JSON.stringify(successorVerdict).includes(dummy));
    }
  }
  // A short prefix alone is not an issued credential: still a valid
  // provenance ref (full-format boundary, no over-blocking), and
  // sha256:<64 hex> digest fields keep passing in the base bundle.
  const shortRef = windowsEvidence();
  shortRef.environment.nativeArtifact.provenanceRef = 'kr_short-ref';
  assert.equal(checkWindows(shortRef).ok, true);
});

test('P6: observed reason must match the case semantics', () => {
  // Pin the platform-policy codes so the fixture map cannot drift.
  assert.equal(REQUIRED_CASE_REASONS.acl_broad_grant_refused,
    'acl_broad_grant');
  assert.equal(REQUIRED_CASE_REASONS.junction_refused, 'reparse_point');
  assert.equal(REQUIRED_CASE_REASONS.second_writer_refused, 'lock_held');
  assert.equal(REQUIRED_CASE_REASONS.native_inspector_missing_refused,
    'native_unavailable');

  const generic = windowsEvidence();
  generic.guardCases[0].observedReasonCode = 'refused_as_expected';
  const genericVerdict = checkWindows(generic);
  assert.equal(genericVerdict.ok, false);
  assert.ok(genericVerdict.reasonCodes.includes(
    'guard_cases_acl_broad_grant_refused_reason_mismatch'));
  assert.equal(genericVerdict.failureKind, 'qualification');

  const swapped = windowsEvidence();
  const junction = swapped.guardCases
    .find((c) => c.caseId === 'junction_refused');
  junction.observedReasonCode = 'acl_broad_grant';
  assert.equal(checkWindows(swapped).ok, false);

  const ordering = windowsEvidence();
  ordering.orderingCases[0].observedReasonCode = 'refused_as_expected';
  assert.equal(checkWindows(ordering).ok, false);
});

test('P6/P7: failureKind separates schema from qualification', () => {
  assert.equal(checkWindows(windowsEvidence()).failureKind, 'none');

  const schema = windowsEvidence();
  schema.extra = true;
  assert.equal(checkWindows(schema).failureKind, 'schema');

  const stale = windowsEvidence();
  stale.completedAt = NOW - 8 * 24 * 60 * 60_000;
  const staleVerdict = checkWindows(stale);
  assert.equal(staleVerdict.failureKind, 'qualification');
  assert.ok(staleVerdict.reasonCodes.includes('completed_at_stale'));

  const mixed = successorEvidence();
  mixed.approval.extra = true;
  mixed.binding.routeState = 'admission_required';
  assert.equal(checkSuccessor(mixed).failureKind, 'mixed');
});
