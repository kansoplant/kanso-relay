// Never log arbitrary error messages, provider bodies or caller-supplied codes.
const CODES = new Set([
  'wake_unavailable', 'reconcile_required', 'handoff_reconcile_required',
  'handoff_pending', 'handoff_delivery_uncertain', 'handoff_terminal_mismatch',
  'handoff_epoch_mismatch', 'coordinator_handoff_required', 'coordinator_busy',
  'coordinator_state_invalid', 'coordinator_state_missing', 'coordinator_session_missing',
  'coordinator_recovery_required', 'coordinator_branch_not_main', 'coordinator_worktree_dirty',
  'retirement_required', 'retirement_checkpoint_changed', 'predecessor_absence_grace',
  'predecessor_liveness_unknown', 'checkpoint_missing', 'checkpoint_stale',
  'checkpoint_changed', 'checkpoint_head_mismatch', 'checkpoint_terminal_mismatch',
  'checkpoint_path_invalid', 'checkpoint_too_large', 'bootstrap_recovery_limit',
  'orphan_terminal_live', 'orphan_lease_live', 'orphan_lease_conflict', 'orphan_lease_unknown',
  'pool_unhealthy', 'pool_unreachable', 'pool_auth_failed', 'pool_not_found',
  'pool_conflict', 'pool_http_error', 'pool_acquire_failed', 'pool_backoff',
  'pool_release_unconfirmed', 'no_eligible_profile', 'rotation_limit_reached',
  'terminal_not_ready', 'terminal_launch_failed', 'terminal_exited',
  'terminal_status_unknown', 'terminal_health_unknown', 'terminal_identity_unknown',
  'terminal_profile_unknown', 'terminal_quota_exhausted', 'terminal_action_required',
  'recipient_delivery_held', 'recipient_mismatch', 'recipient_handle_required',
  'ambiguous_terminal', 'orca_unavailable', 'launch_reconcile_required',
  'session_state_invalid',
]);
const ACTIONS = new Set(['operator_reconciliation', 'fail_closed', 'wait_reconciliation', 'rotate']);
export function wakeDiagnostic(result) {
  return { code: CODES.has(result?.code) ? result.code : 'wake_unavailable',
    ...(ACTIONS.has(result?.action) ? { action: result.action } : {}),
    ...(result?.pending === true ? { pending: true } : {}) };
}
