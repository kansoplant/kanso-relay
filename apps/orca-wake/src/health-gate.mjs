// Pre-delivery pool/terminal health gate (watcher incident 2026-12-13).
//
// Mandatory before delivering a wake into an existing terminal OR
// opening a new one. A live terminal is not proof of a usable
// terminal: the incident terminal was quota-exhausted, absorbed the
// wake, never claimed/ACKed, and blocked Pool from opening a fresh
// terminal. Unknown identity/profile fails closed; automated
// rotation is allowed only for adapter-managed leased terminals.

export const ROTATABLE_CODES = new Set([
  'terminal_quota_exhausted',
  'terminal_action_required',
  'terminal_no_progress',
]);

/**
 * @param {object} input
 * @param {boolean} [input.watcherAlive] watcher process alive (not stale PID)
 * @param {object} [input.terminal]
 * @param {string} [input.terminal.handle]
 * @param {boolean} [input.terminal.workspaceExact] exact canonical workspace match
 * @param {boolean} [input.terminal.profileKnown] profile authoritatively mapped
 * @param {boolean} [input.terminal.adapterManaged] adapter-owned leased terminal
 * @param {string} [input.terminal.status] ready|started|blocked|quota_exhausted|unknown|absent|exited
 * @param {string} [input.terminal.quotaStatus] available|quota_exhausted|auth_required
 * @param {number|null} [input.terminal.lastWakeAt] epoch ms of last wake delivery
 * @param {number|null} [input.terminal.lastProgressAt] epoch ms of last claim/ACK progress
 * @param {number} [input.now]
 * @param {number} [input.noProgressMs] wake with no progress beyond this is unhealthy
 * @returns {{ healthy: boolean, code: string, action: 'deliver'|'rotate'|'operator_reconciliation'|'fail_closed' }}
 */
export function evaluatePreDeliveryHealth({
  watcherAlive = true,
  terminal = {},
  now = Date.now(),
  noProgressMs = 300_000,
} = {}) {
  const decide = (code) => {
    if (code === 'healthy') return { healthy: true, code, action: 'deliver' };
    if (ROTATABLE_CODES.has(code) && terminal.adapterManaged === true) {
      return { healthy: false, code, action: 'rotate' };
    }
    if (
      code === 'terminal_profile_unknown' ||
      code === 'terminal_identity_unknown' ||
      ROTATABLE_CODES.has(code)
    ) {
      // Legacy/pre-existing terminals whose profile/health cannot be
      // authoritatively mapped: fail closed for operator
      // reconciliation, never guess, never absorb the wake.
      return { healthy: false, code, action: 'operator_reconciliation' };
    }
    return { healthy: false, code, action: 'fail_closed' };
  };

  if (watcherAlive !== true) return decide('watcher_stale');
  if (!terminal.handle || terminal.workspaceExact !== true) {
    return decide('terminal_identity_unknown');
  }
  if (terminal.profileKnown !== true) {
    return decide('terminal_profile_unknown');
  }
  if (
    terminal.quotaStatus === 'quota_exhausted' ||
    terminal.quotaStatus === 'auth_required' ||
    terminal.status === 'quota_exhausted'
  ) {
    return decide('terminal_quota_exhausted');
  }
  if (terminal.status === 'blocked' || terminal.status === 'action_required') {
    return decide('terminal_action_required');
  }
  if (terminal.status === 'absent' || terminal.status === 'exited') {
    return decide('terminal_absent');
  }
  if (
    terminal.status != null &&
    terminal.status !== 'ready' &&
    terminal.status !== 'started'
  ) {
    return decide('terminal_status_unknown');
  }
  // No-progress: a wake was delivered, the entry is being presented
  // again, and no claim/ACK progress was observed since.
  if (
    typeof terminal.lastWakeAt === 'number' &&
    now - terminal.lastWakeAt > noProgressMs &&
    (terminal.lastProgressAt == null ||
      terminal.lastProgressAt <= terminal.lastWakeAt)
  ) {
    return decide('terminal_no_progress');
  }
  return decide('healthy');
}
