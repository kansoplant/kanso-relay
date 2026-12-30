// Gate 0 successor binding evidence (plan v3 P7, activation R1).
//
// A successor Codex session inherits NOTHING from its predecessor:
// not the node token, not the registration, not a Pool lease, not a
// journal. The historical tk7 provisioning (2026-12-29) is evidence
// about that session only. Before any live admission, the exact
// successor must be authorised on its own and prove it with fresh
// own-resource metadata verification.
//
// This module only validates that evidence bundle against an exact
// expectation derived from the Owner-approved scope. It creates no
// credential, registration or binding, reads no token, and its ok
// verdict does not authorise exact-run, route change or claim: the
// bundle must still show route `legacy` and daemon `disabled`.

import {
  EvidenceVerdict, checkClockOptions, checkFresh, exactKeys, finishVerdict,
  isCredentialShaped, isFiniteTimestamp, isEvidenceString,
  isPositiveInteger, isSha256Digest, isTokenRef, scanForLeaks,
} from './evidence-common';

/** Exact binding the Owner-approved Gate 0 scope names. */
export interface SuccessorBindingExpectation {
  approvalId: string;
  recipientId: string;
  nodeId: string;
  registrationId: string;
  registrationGeneration: number;
  sessionGeneration: number;
  /** Digests of local refs: home/thread/workspace never leave raw. */
  homeIdentityDigest: string;
  threadRefDigest: string;
  workspaceRefDigest: string;
  sessionRefDigest: string;
  model: string;
  policyDigest: string;
  providerVersionPin: string;
  routeKind: 'app_server' | 'queue';
  /** Predecessor registration that must NOT be reused (e.g. tk7). */
  predecessorRegistrationId: string;
  predecessorNodeId: string;
}

const TOP_KEYS = [
  'schemaVersion', 'kind', 'approval', 'binding', 'credential',
  'ownResourceVerification',
] as const;
const APPROVAL_KEYS = [
  'approvalId', 'scope', 'recipientId', 'registrationId',
  'sessionRefDigest', 'expiresAt',
] as const;
const BINDING_KEYS = [
  'nodeId', 'registrationId', 'registrationGeneration', 'recipientId',
  'providerKind', 'routeKind', 'routeState', 'daemonState',
  'sessionGeneration', 'homeIdentityDigest', 'threadRefDigest',
  'workspaceRefDigest', 'sessionRefDigest', 'model', 'policyDigest',
  'providerVersionPin',
] as const;
const CREDENTIAL_KEYS = [
  'provenance', 'tokenRef', 'predecessorTokenReused',
  'predecessorRegistrationReused', 'predecessorLeaseReused',
  'inheritedFrom',
] as const;
const VERIFY_KEYS = [
  'method', 'verifiedAt', 'nodeId', 'registrationId',
  'registrationGeneration', 'recipientId', 'sessionGeneration',
  'routeState', 'daemonState', 'result',
] as const;

function expectEqual(
  actual: unknown, expected: unknown, code: string, reasons: string[],
): void {
  if (actual !== expected) reasons.push(code);
}

export function validateSuccessorBindingEvidence(
  evidence: unknown,
  expectation: SuccessorBindingExpectation,
  options: { nowMs: number; maxVerificationAgeMs?: number },
): EvidenceVerdict {
  const reasons: string[] = [];
  const clockValid = checkClockOptions(
    options.nowMs, options.maxVerificationAgeMs ?? 15 * 60_000, reasons);
  scanForLeaks(evidence, reasons);
  if (!exactKeys(evidence, TOP_KEYS, 'successor_evidence', reasons)) {
    return finishVerdict(evidence, reasons);
  }
  if (evidence.schemaVersion !== 1) reasons.push('schema_version_mismatch');
  if (evidence.kind !== 'gate0_successor_binding_evidence') {
    reasons.push('evidence_kind_mismatch');
  }

  const approval = evidence.approval;
  if (exactKeys(approval, APPROVAL_KEYS, 'approval', reasons)) {
    expectEqual(approval.approvalId, expectation.approvalId,
      'approval_id_mismatch', reasons);
    expectEqual(approval.scope, 'gate0_successor_binding',
      'approval_scope_mismatch', reasons);
    expectEqual(approval.recipientId, expectation.recipientId,
      'approval_recipient_mismatch', reasons);
    expectEqual(approval.registrationId, expectation.registrationId,
      'approval_registration_mismatch', reasons);
    expectEqual(approval.sessionRefDigest, expectation.sessionRefDigest,
      'approval_session_mismatch', reasons);
    if (!isFiniteTimestamp(approval.expiresAt) ||
        (clockValid && approval.expiresAt <= options.nowMs)) {
      reasons.push('approval_expired_or_invalid');
    }
  }

  const binding = evidence.binding;
  if (exactKeys(binding, BINDING_KEYS, 'binding', reasons)) {
    const pairs: Array<[unknown, unknown, string]> = [
      [binding.nodeId, expectation.nodeId, 'node_mismatch'],
      [binding.registrationId, expectation.registrationId,
        'registration_mismatch'],
      [binding.registrationGeneration, expectation.registrationGeneration,
        'registration_generation_mismatch'],
      [binding.recipientId, expectation.recipientId, 'recipient_mismatch'],
      [binding.providerKind, 'codex', 'provider_kind_mismatch'],
      [binding.routeKind, expectation.routeKind, 'route_kind_mismatch'],
      // Gate 0 is provisioning evidence only: live route/daemon
      // states in the bundle mean the gate was skipped, not passed.
      [binding.routeState, 'legacy', 'route_not_legacy'],
      [binding.daemonState, 'disabled', 'daemon_not_disabled'],
      [binding.sessionGeneration, expectation.sessionGeneration,
        'session_generation_mismatch'],
      [binding.homeIdentityDigest, expectation.homeIdentityDigest,
        'home_mismatch'],
      [binding.threadRefDigest, expectation.threadRefDigest,
        'thread_mismatch'],
      [binding.workspaceRefDigest, expectation.workspaceRefDigest,
        'workspace_mismatch'],
      [binding.sessionRefDigest, expectation.sessionRefDigest,
        'session_mismatch'],
      [binding.model, expectation.model, 'model_mismatch'],
      [binding.policyDigest, expectation.policyDigest, 'policy_mismatch'],
      [binding.providerVersionPin, expectation.providerVersionPin,
        'provider_version_pin_mismatch'],
    ];
    for (const [actual, expected, code] of pairs) {
      expectEqual(actual, expected, code, reasons);
    }
    for (const field of [
      'homeIdentityDigest', 'threadRefDigest', 'workspaceRefDigest',
      'sessionRefDigest', 'policyDigest',
    ] as const) {
      if (!isSha256Digest(binding[field])) {
        reasons.push(`${field}_not_digest`);
      }
    }
    if (!isPositiveInteger(binding.registrationGeneration) ||
        !isPositiveInteger(binding.sessionGeneration)) {
      reasons.push('generation_invalid');
    }
    if (binding.registrationId === expectation.predecessorRegistrationId) {
      reasons.push('predecessor_registration_reused');
    }
    if (binding.nodeId === expectation.predecessorNodeId) {
      reasons.push('predecessor_node_reused');
    }
  }

  const credential = evidence.credential;
  if (exactKeys(credential, CREDENTIAL_KEYS, 'credential', reasons)) {
    if (credential.provenance !== 'fresh_provisioned' &&
        credential.provenance !== 'fresh_rotated') {
      reasons.push('credential_provenance_not_fresh');
    }
    if (isCredentialShaped(credential.tokenRef)) {
      reasons.push('token_ref_credential_shaped');
    } else if (!isTokenRef(credential.tokenRef)) {
      reasons.push('token_ref_not_namespaced_reference');
    }
    if (credential.predecessorTokenReused !== false) {
      reasons.push('predecessor_token_reused');
    }
    if (credential.predecessorRegistrationReused !== false) {
      reasons.push('predecessor_registration_reused');
    }
    if (credential.predecessorLeaseReused !== false) {
      reasons.push('predecessor_lease_reused');
    }
    if (credential.inheritedFrom !== null) {
      reasons.push('binding_inherited_from_predecessor');
    }
  }

  const verify = evidence.ownResourceVerification;
  if (exactKeys(verify, VERIFY_KEYS, 'own_resource_verification', reasons)) {
    expectEqual(verify.method, 'own_resource_metadata',
      'verification_method_mismatch', reasons);
    expectEqual(verify.result, 'match', 'verification_not_match', reasons);
    expectEqual(verify.nodeId, expectation.nodeId,
      'verification_node_mismatch', reasons);
    expectEqual(verify.registrationId, expectation.registrationId,
      'verification_registration_mismatch', reasons);
    expectEqual(verify.registrationGeneration,
      expectation.registrationGeneration,
      'verification_generation_mismatch', reasons);
    expectEqual(verify.recipientId, expectation.recipientId,
      'verification_recipient_mismatch', reasons);
    expectEqual(verify.sessionGeneration, expectation.sessionGeneration,
      'verification_session_generation_mismatch', reasons);
    expectEqual(verify.routeState, 'legacy',
      'verification_route_not_legacy', reasons);
    expectEqual(verify.daemonState, 'disabled',
      'verification_daemon_not_disabled', reasons);
    checkFresh(verify.verifiedAt, options.nowMs,
      options.maxVerificationAgeMs ?? 15 * 60_000,
      'own_resource_verification', reasons);
  }

  if (!isEvidenceString(expectation.approvalId)) {
    reasons.push('expectation_approval_missing');
  }
  return finishVerdict(evidence, reasons);
}
