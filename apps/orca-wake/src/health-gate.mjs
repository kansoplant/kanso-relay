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
]);

/**
 * @param {object} input
 * @param {object} [input.watcherHealth] one validated watcher-health snapshot
 * @param {object} [input.terminal]
 * @param {string} [input.terminal.handle]
 * @param {boolean} [input.terminal.workspaceExact] exact canonical workspace match
 * @param {boolean} [input.terminal.profileKnown] profile authoritatively mapped
 * @param {boolean} [input.terminal.adapterManaged] adapter-owned leased terminal
 * @param {string} [input.terminal.profileStatusSource] pool|operator_registration|unknown
 * @param {string} [input.terminal.status] ready|started|blocked|quota_exhausted|unknown|absent|exited
 * @param {string} [input.terminal.quotaStatus] available|quota_exhausted|auth_required
 * @param {number|null} [input.terminal.lastWakeAt] epoch ms of last wake delivery
 * @param {number|null} [input.terminal.lastProgressAt] epoch ms of last claim/ACK progress
 * @param {number|null} [input.terminal.idleSince] first ready observation since last non-ready status
 * @param {number} [input.now]
 * @param {number} [input.noProgressMs] idle pending-wake age before advisory attention
 * @returns {{ healthy: boolean, code: string, action: 'deliver'|'rotate'|'operator_reconciliation'|'fail_closed' }}
 */
export function evaluatePreDeliveryHealth({
  watcherHealth = null,
  terminal = {},
  now = Date.now(),
  noProgressMs = 300_000,
} = {}) {
  const decide = (code) => {
    if (code === 'healthy') return { healthy: true, code, action: 'deliver' };
    if (code === 'terminal_no_progress') return { healthy: true, code, action: 'deliver', attention: true };
    if (
      ROTATABLE_CODES.has(code) &&
      terminal.adapterManaged === true &&
      terminal.profileStatusSource === 'pool'
    ) {
      return { healthy: false, code, action: 'rotate' };
    }
    if (
      code === 'terminal_profile_unknown' ||
      code === 'terminal_identity_unknown' ||
      code === 'terminal_health_unknown' ||
      code === 'terminal_status_unknown' ||
      ROTATABLE_CODES.has(code)
    ) {
      // Legacy/pre-existing terminals whose profile/health cannot be
      // authoritatively mapped: fail closed for operator
      // reconciliation, never guess, never absorb the wake.
      return { healthy: false, code, action: 'operator_reconciliation' };
    }
    return { healthy: false, code, action: 'fail_closed' };
  };

  if (watcherHealth?.alive !== true) {
    return decide(watcherHealth?.code ?? 'watcher_stale');
  }
  if (!terminal.handle || terminal.workspaceExact !== true) {
    return decide('terminal_identity_unknown');
  }
  if (terminal.profileKnown !== true) {
    return decide('terminal_profile_unknown');
  }
  // A configured legacy handle/profile is routing information only.
  // It is not an authoritative health source and can never make a
  // pre-existing terminal eligible for automatic delivery/rotation.
  if (
    terminal.adapterManaged !== true ||
    terminal.profileStatusSource !== 'pool'
  ) {
    return decide('terminal_health_unknown');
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
  if (terminal.status !== 'ready' && terminal.status !== 'started') {
    return decide('terminal_status_unknown');
  }
  // Unknown Pool/profile health is never healthy: only an explicit
  // 'available' quota status passes. Missing/other values fail closed.
  if (terminal.quotaStatus !== 'available') {
    return decide('terminal_health_unknown');
  }
  // Pending mail is not proof a busy agent is stuck. Require an observed
  // idle interval after delivery/activity; unknown status already fails closed.
  if (
    terminal.status === 'ready' &&
    Number.isFinite(terminal.lastWakeAt) && Number.isFinite(terminal.idleSince) &&
    now - Math.max(terminal.lastWakeAt, terminal.idleSince, terminal.lastProgressAt ?? 0) > noProgressMs
  ) {
    return decide('terminal_no_progress');
  }
  return decide('healthy');
}

/**
 * Single HealthSnapshot provider: the only place terminal/profile/
 * watcher observations are assembled into a gate snapshot, so no
 * caller can invent a healthy default for unknown health.
 * deps: getWatcherHealthSnapshot(), readStatus(handle), inspectQuota(handle)
 *   -> 'available'|'quota_exhausted'|'auth_required'|'unknown'|null
 */
export function createHealthSnapshotProvider({ getWatcherHealthSnapshot, readStatus, inspectQuota, now = () => Date.now(), noProgressMs = 300_000 } = {}) {
  const idleObservations = new Map();
  return {
    async snapshot({ handle, workspaceExact, profileKnown, adapterManaged, profile = null, leaseId = null, lastWakeAt = null, lastProgressAt = null }) {
      let watcherHealth = null;
      try { watcherHealth = await getWatcherHealthSnapshot?.(); } catch { watcherHealth = null; }
      let status = 'unknown';
      try { status = (await readStatus?.(handle)) ?? 'unknown'; } catch { status = 'unknown'; }
      // A fresh ready observation begins the grace after busy/unknown/blocked.
      // Polling a non-ready status breaks idle continuity; never infer it from
      // the age of a pending message or from a previous terminal's activity.
      if (status !== 'ready') idleObservations.delete(handle);
      else if (!idleObservations.has(handle)) idleObservations.set(handle, now());
      if (idleObservations.size > 64) idleObservations.delete(idleObservations.keys().next().value);
      const idleSince = idleObservations.get(handle) ?? null;
      let quotaStatus = 'unknown';
      let profileStatusSource = 'unknown';
      try {
        const inspected = await inspectQuota?.(handle, { adapterManaged, profile, leaseId });
        if (typeof inspected === 'string') quotaStatus = inspected;
        else if (inspected && typeof inspected === 'object') {
          quotaStatus = inspected.status ?? 'unknown';
          profileStatusSource = inspected.source ?? 'unknown';
        }
      } catch { quotaStatus = 'unknown'; }
      return {
        watcherHealth,
        now: now(), noProgressMs,
        terminal: { handle, workspaceExact: workspaceExact === true, profileKnown: profileKnown === true, adapterManaged: adapterManaged === true, profileStatusSource, status, quotaStatus, lastWakeAt, lastProgressAt, idleSince },
      };
    },
    async evaluate(args) { return evaluatePreDeliveryHealth(await this.snapshot(args)); },
  };
}

/**
 * Shared held-delivery state machine for launched, owned and existing
 * targets. Held mail is stored by Orca: never resend it. Later ticks
 * only re-check readiness. Age raises attention once, never retirement
 * or another send: held mail is already stored for this terminal.
 */
export function createHeldDeliveryStateMachine({ now = () => Date.now(), noProgressMs = 300_000 } = {}) {
  let held = null; // { handle, key, since, mailSent }
  return {
    record({ handle, key = null, mailSent = true, epoch = null }) { held = { handle, key, mailSent, epoch, since: now() }; return { ...held }; },
    current() { return held ? { ...held } : null; },
    clear() { held = null; },
    /** Decide a re-presentation. Returns null when nothing held for key. */
    check({ key = null, status }) {
      if (!held || (key != null && held.key != null && key !== held.key)) return null;
      if (!held.mailSent) return { action: status === 'ready' || status === 'started' ? 'send_once' : 'wait', handle: held.handle };
      if (status === 'ready' || status === 'started') { const h = held.handle; held = null; return { action: 'delivered', handle: h }; }
      if (now() - held.since > noProgressMs && !held.attentionReported) {
        held.attentionReported = true;
        return { action: 'wait_held', code: 'recipient_delivery_held', handle: held.handle, attention: true };
      }
      return { action: 'wait_held', code: 'recipient_delivery_held', handle: held.handle };
    },
  };
}
