// Windows durability qualification evidence (plan v3 P6, Gate 3).
//
// The native binding does not exist yet: on win32 the daemon fails
// closed with `native_unavailable` (durability-windows.ts) and no
// durability is claimed. This module freezes what the Windows run
// must hand back so Hanah/Codex review evidence, not prose: exact
// case sets for the handle-based inspector, ACL, single-writer
// lock, flush/anchor ordering and crash recovery at every boundary
// (journal, admission, submit, evidence, ACK), bound to the exact
// registration, daemon build, config and native artifact digest.
//
// Validating a bundle never upgrades a claim by itself: power-loss
// stays `not_claimed` unless the scoped power-loss cases are all
// present and passing, and even then only for the recorded
// OS/filesystem/storage scope. Synthetic data only; a bundle
// carrying paths, secrets or a fresh-submit licence is refused.

import {
  EvidenceVerdict, checkClockOptions, checkFresh, exactKeys, finishVerdict,
  isBareRef, isEvidenceString, isPositiveInteger, isRecord,
  isSha256Digest, scanForLeaks,
} from './evidence-common';

export const REQUIRED_GUARD_CASES = [
  'acl_broad_grant_refused', 'acl_unprotected_dacl_refused',
  'acl_wrong_owner_sid_refused', 'acl_foreign_grant_refused',
  'acl_system_without_policy_refused', 'junction_refused',
  'symlink_refused', 'mount_point_refused', 'hardlink_gt1_refused',
  'alternate_data_stream_refused', 'reserved_name_refused',
  'long_path_refused', 'identity_swap_refused',
  'native_inspector_missing_refused',
] as const;

export const REQUIRED_LOCK_CASES = [
  'second_writer_refused', 'lock_released_on_holder_death',
  'no_manual_stale_lock_deletion',
] as const;

export const REQUIRED_ORDERING_CASES = [
  'append_flush_before_anchor_publish',
  'anchor_tmp_flush_before_move',
  'move_without_replacefile_write_through',
  'anchor_verified_by_handle',
  'flush_file_only_not_namespace_claim',
  'protected_dacl_created_atomically',
] as const;

/** Crash boundary -> the only classification evidence may report. */
export const REQUIRED_CRASH_CASES: Readonly<Record<string, string>> = {
  journal_before_append: 'not_recorded',
  journal_append_partial: 'recorded_intent_held',
  journal_appended_not_flushed: 'recorded_intent_held',
  journal_flushed_anchor_unpublished: 'recorded_intent_held',
  anchor_publish_outcome_unknown: 'unknown_publication_held',
  admission_granted_before_submit: 'recorded_intent_held',
  submit_started_outcome_unknown: 'in_doubt',
  evidence_recorded_before_canonical: 'canonical_pending',
  ack_sent_outcome_unknown: 'ack_unknown',
  disk_full_during_append: 'recorded_intent_held',
  sharing_violation_antivirus_lock: 'recorded_intent_held',
  anchor_ahead_or_divergent: 'refused_integrity',
  journal_or_anchor_missing: 'refused_integrity',
};

export const POWER_LOSS_CASES = [
  'machine_restart_recovery', 'vm_hard_power_off_recovery',
  'storage_write_cache_recorded', 'namespace_persistence_proven',
] as const;

/**
 * The only observed reason code each case may report. A generic
 * `refused_as_expected` proves nothing: guard cases must name the
 * refusal the platform policy actually returns (`acl_*`,
 * `reparse_point`, `hardlink_count`, ...), lock/ordering/power-loss
 * cases must name the positive fact they observed. A case reporting
 * another case's reason is a semantic mismatch, not a pass.
 */
export const REQUIRED_CASE_REASONS: Readonly<Record<string, string>> = {
  acl_broad_grant_refused: 'acl_broad_grant',
  acl_unprotected_dacl_refused: 'acl_not_protected',
  acl_wrong_owner_sid_refused: 'acl_owner_mismatch',
  acl_foreign_grant_refused: 'acl_foreign_grant',
  acl_system_without_policy_refused: 'acl_foreign_grant',
  junction_refused: 'reparse_point',
  symlink_refused: 'reparse_point',
  mount_point_refused: 'reparse_point',
  hardlink_gt1_refused: 'hardlink_count',
  alternate_data_stream_refused: 'alternate_data_stream',
  reserved_name_refused: 'reserved_name',
  long_path_refused: 'path_too_long',
  identity_swap_refused: 'identity_mismatch',
  native_inspector_missing_refused: 'native_unavailable',
  second_writer_refused: 'lock_held',
  lock_released_on_holder_death: 'lock_released_by_os',
  no_manual_stale_lock_deletion: 'stale_lock_not_manually_deleted',
  append_flush_before_anchor_publish:
    'flush_completed_before_anchor_publish',
  anchor_tmp_flush_before_move: 'anchor_tmp_flushed_before_move',
  move_without_replacefile_write_through:
    'move_completed_without_write_through_flag',
  anchor_verified_by_handle: 'anchor_identity_verified_by_handle',
  flush_file_only_not_namespace_claim:
    'namespace_persistence_not_claimed',
  protected_dacl_created_atomically: 'protected_dacl_present_at_create',
  machine_restart_recovery: 'recovered_after_machine_restart',
  vm_hard_power_off_recovery: 'recovered_after_vm_hard_power_off',
  storage_write_cache_recorded: 'storage_write_cache_scope_recorded',
  namespace_persistence_proven: 'namespace_persistence_proven_in_scope',
};

export interface WindowsDurabilityExpectation {
  registrationId: string;
  registrationGeneration: number;
  daemonBuildDigest: string;
  configDigest: string;
  nativeArtifactSha256: string;
}

const TOP_KEYS = [
  'schemaVersion', 'kind', 'environment', 'layout', 'guardCases',
  'lockCases', 'orderingCases', 'crashCases', 'powerLossClaim',
  'powerLossCases', 'completedAt',
] as const;
const ENV_KEYS = [
  'platform', 'windowsBuild', 'filesystem', 'storageScopeDigest',
  'serviceAccountSidDigest', 'runtimeAdmin', 'provisioningSeparate',
  'syntheticDataOnly', 'registrationId', 'registrationGeneration',
  'daemonBuildDigest', 'configDigest', 'nativeArtifact',
] as const;
const NATIVE_KEYS = ['name', 'sha256', 'provenanceRef', 'linked'] as const;
const LAYOUT_KEYS = [
  'stateDirDigest', 'journalDirDigest', 'anchorDirDigest',
  'outsideProjectRepo',
] as const;
const CASE_KEYS = [
  'caseId', 'result', 'observedReasonCode', 'evidenceDigest',
] as const;
const CRASH_KEYS = [
  'caseId', 'result', 'classification', 'recordedIntentKept',
  'freshSubmitAllowed', 'serverContinuityChecked', 'evidenceDigest',
] as const;

function checkCaseSet(
  value: unknown, required: readonly string[], label: string,
  reasons: string[],
): void {
  if (!Array.isArray(value)) {
    reasons.push(`${label}_not_array`);
    return;
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (!exactKeys(entry, CASE_KEYS, label, reasons)) continue;
    if (!isEvidenceString(entry.caseId) || seen.has(entry.caseId)) {
      reasons.push(`${label}_duplicate_or_invalid_case`);
      continue;
    }
    seen.add(entry.caseId);
    if (entry.result !== 'pass') {
      reasons.push(`${label}_${entry.caseId}_not_pass`);
    }
    if (!isBareRef(entry.observedReasonCode)) {
      reasons.push(`${label}_${entry.caseId}_reason_code_invalid`);
    } else if (required.includes(entry.caseId) &&
        entry.observedReasonCode !== REQUIRED_CASE_REASONS[entry.caseId]) {
      reasons.push(`${label}_${entry.caseId}_reason_mismatch`);
    }
    if (!isSha256Digest(entry.evidenceDigest)) {
      reasons.push(`${label}_evidence_digest_invalid`);
    }
  }
  for (const caseId of required) {
    if (!seen.has(caseId)) reasons.push(`${label}_missing_${caseId}`);
  }
  for (const caseId of seen) {
    if (!required.includes(caseId)) reasons.push(`${label}_unknown_${caseId}`);
  }
}

function checkCrashCases(value: unknown, reasons: string[]): void {
  if (!Array.isArray(value)) {
    reasons.push('crash_cases_not_array');
    return;
  }
  const seen = new Set<string>();
  for (const entry of value) {
    if (!exactKeys(entry, CRASH_KEYS, 'crash_case', reasons)) continue;
    const caseId = entry.caseId;
    if (!isEvidenceString(caseId) || seen.has(caseId) ||
        !(caseId in REQUIRED_CRASH_CASES)) {
      reasons.push('crash_case_duplicate_or_unknown');
      continue;
    }
    seen.add(caseId);
    if (entry.result !== 'pass') {
      reasons.push(`crash_case_${caseId}_not_pass`);
    }
    if (entry.classification !== REQUIRED_CRASH_CASES[caseId]) {
      reasons.push(`crash_case_${caseId}_classification_mismatch`);
    }
    // No crash window ever licences a fresh submit of the same
    // command; before_append may only be not_recorded with server
    // continuity checked, every other row keeps recorded intent.
    if (entry.freshSubmitAllowed !== false) {
      reasons.push(`crash_case_${caseId}_fresh_submit_allowed`);
    }
    if (caseId === 'journal_before_append') {
      if (entry.serverContinuityChecked !== true) {
        reasons.push('crash_case_before_append_without_continuity');
      }
    } else if (entry.recordedIntentKept !== true) {
      reasons.push(`crash_case_${caseId}_intent_not_kept`);
    }
    if (!isSha256Digest(entry.evidenceDigest)) {
      reasons.push('crash_case_evidence_digest_invalid');
    }
  }
  for (const caseId of Object.keys(REQUIRED_CRASH_CASES)) {
    if (!seen.has(caseId)) reasons.push(`crash_cases_missing_${caseId}`);
  }
}

export function validateWindowsDurabilityEvidence(
  evidence: unknown,
  expectation: WindowsDurabilityExpectation,
  options: { nowMs: number; maxAgeMs?: number },
): EvidenceVerdict & {
  processKillRecovery: 'qualified_scoped' | 'not_qualified';
  powerLossDurability: 'qualified_scoped' | 'not_claimed';
} {
  const reasons: string[] = [];
  checkClockOptions(
    options.nowMs, options.maxAgeMs ?? 7 * 24 * 60 * 60_000, reasons);
  scanForLeaks(evidence, reasons);
  const done = () => {
    const verdict = finishVerdict(evidence, reasons);
    const claim = isRecord(evidence) ? evidence.powerLossClaim : null;
    return {
      ...verdict,
      processKillRecovery: verdict.ok
        ? 'qualified_scoped' as const : 'not_qualified' as const,
      powerLossDurability: verdict.ok && claim === 'qualified_scoped'
        ? 'qualified_scoped' as const : 'not_claimed' as const,
    };
  };
  if (!exactKeys(evidence, TOP_KEYS, 'windows_evidence', reasons)) {
    return done();
  }
  if (evidence.schemaVersion !== 1) reasons.push('schema_version_mismatch');
  if (evidence.kind !== 'windows_durability_qualification_evidence') {
    reasons.push('evidence_kind_mismatch');
  }
  checkFresh(evidence.completedAt, options.nowMs,
    options.maxAgeMs ?? 7 * 24 * 60 * 60_000, 'completed_at', reasons);

  const env = evidence.environment;
  if (exactKeys(env, ENV_KEYS, 'environment', reasons)) {
    if (env.platform !== 'win32') reasons.push('platform_not_win32');
    if (!isBareRef(env.windowsBuild)) reasons.push('windows_build_invalid');
    if (env.filesystem !== 'NTFS') reasons.push('filesystem_not_ntfs');
    if (!isSha256Digest(env.storageScopeDigest)) {
      reasons.push('storage_scope_not_digest');
    }
    if (!isSha256Digest(env.serviceAccountSidDigest)) {
      reasons.push('service_account_sid_not_digest');
    }
    if (env.runtimeAdmin !== false) reasons.push('runtime_runs_as_admin');
    if (env.provisioningSeparate !== true) {
      reasons.push('provisioning_not_separate');
    }
    if (env.syntheticDataOnly !== true) {
      reasons.push('non_synthetic_data_used');
    }
    if (env.registrationId !== expectation.registrationId) {
      reasons.push('registration_mismatch');
    }
    if (env.registrationGeneration !== expectation.registrationGeneration ||
        !isPositiveInteger(env.registrationGeneration)) {
      reasons.push('registration_generation_mismatch');
    }
    if (env.daemonBuildDigest !== expectation.daemonBuildDigest) {
      reasons.push('daemon_build_mismatch');
    }
    if (env.configDigest !== expectation.configDigest) {
      reasons.push('config_mismatch');
    }
    const native = env.nativeArtifact;
    if (exactKeys(native, NATIVE_KEYS, 'native_artifact', reasons)) {
      if (!isBareRef(native.name)) reasons.push('native_name_invalid');
      if (native.sha256 !== expectation.nativeArtifactSha256 ||
          !isSha256Digest(native.sha256)) {
        reasons.push('native_artifact_hash_mismatch');
      }
      if (!isBareRef(native.provenanceRef)) {
        reasons.push('native_provenance_invalid');
      }
      if (native.linked !== true) reasons.push('native_not_linked');
    }
  }

  const layout = evidence.layout;
  if (exactKeys(layout, LAYOUT_KEYS, 'layout', reasons)) {
    const digests = [
      layout.stateDirDigest, layout.journalDirDigest,
      layout.anchorDirDigest,
    ];
    if (!digests.every(isSha256Digest)) reasons.push('layout_not_digests');
    if (new Set(digests).size !== 3) {
      reasons.push('layout_directories_not_separate');
    }
    if (layout.outsideProjectRepo !== true) {
      reasons.push('layout_inside_project_repo');
    }
  }

  checkCaseSet(evidence.guardCases, REQUIRED_GUARD_CASES,
    'guard_cases', reasons);
  checkCaseSet(evidence.lockCases, REQUIRED_LOCK_CASES,
    'lock_cases', reasons);
  checkCaseSet(evidence.orderingCases, REQUIRED_ORDERING_CASES,
    'ordering_cases', reasons);
  checkCrashCases(evidence.crashCases, reasons);

  if (evidence.powerLossClaim === 'qualified_scoped') {
    checkCaseSet(evidence.powerLossCases, POWER_LOSS_CASES,
      'power_loss_cases', reasons);
  } else if (evidence.powerLossClaim === 'not_claimed') {
    if (!Array.isArray(evidence.powerLossCases) ||
        evidence.powerLossCases.length !== 0) {
      reasons.push('power_loss_cases_present_but_not_claimed');
    }
  } else {
    reasons.push('power_loss_claim_invalid');
  }
  return done();
}
