// P6/P7 qualification evidence validators (plan v3 mục 3).
// Simulated bundles only: a passing bundle here proves the evidence
// contract, never Windows durability or a real successor binding.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateSuccessorBindingEvidence, validateWindowsDurabilityEvidence,
  REQUIRED_GUARD_CASES, REQUIRED_LOCK_CASES, REQUIRED_ORDERING_CASES,
  REQUIRED_CRASH_CASES, POWER_LOSS_CASES,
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
      provenance: 'fresh_provisioned', tokenRef: 'node-token-ref-1',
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
  caseId, result: 'pass', observedReasonCode: 'refused_as_expected',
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
