import { confirmExpiredSession } from './session-recovery.mjs';

export function createLeaseRenewal({ getActive, clearActive, sessionState, pool, ttlSeconds,
  terminalExited, handoff, hasBootstrapPending, inspectPoolProfile, handleProfileUnusable,
  scheduleRenew, diagnostic, now }) {
  let settlingLease = null;
  async function settleExit(lease) {
    try {
      await pool.release({ leaseId: lease.leaseId, leaseToken: lease.leaseToken, outcome: 'completed' });
    } catch {
      // A failed release is not settlement. Expiry plus an authoritative Pool
      // observation can settle an already-dead terminal, never a live reader.
      const settled = await confirmExpiredSession({ record: sessionState.getSession(), pool, now });
      if (!settled.ok) {
        diagnostic('pool_release_failed', { profile: lease.profile, reason: settled.code });
        scheduleRenew();
        return { ok: false, code: 'pool_release_unconfirmed' };
      }
    }
    settlingLease = null;
    clearActive();
    diagnostic('terminal_exited_lease_released', { profile: lease.profile });
    return { ok: false, code: 'terminal_exited' };
  }

  return async function renewLease() {
    const lease = getActive();
    if (!lease) return { ok: false, code: 'no_active_lease' };
    // Retirement is irreversible for this exact lease. Later unknown terminal
    // observations must not revive its renewal while release is being retried.
    if (settlingLease === lease) return settleExit(lease);
    settlingLease = null;
    // Exit detection must run even when Pool renew is unavailable/conflicts.
    // During retirement grace keep renewing the exact old lease if possible.
    const exited = await terminalExited(lease.handle);
    const inspected = await inspectPoolProfile(lease.profile, lease.leaseId);
    if (inspected === 'quota_exhausted' || inspected === 'auth_required') {
      await handleProfileUnusable(inspected);
      return { ok: false, code: inspected };
    }
    let exitGate = { ok: true };
    if (exited) {
      if (handoff) {
        exitGate = hasBootstrapPending()
          ? await handoff.recoverBootstrap(lease.handle)
          : await handoff.prepare({ previousHandle: lease.handle, owned: true, reason: 'terminal_exited' });
      }
    }
    if (exited && exitGate.ok) {
      settlingLease = lease;
      return settleExit(lease);
    }
    let result;
    try {
      result = await pool.renew({ leaseId: lease.leaseId, leaseToken: lease.leaseToken, ttlSeconds });
    } catch (error) {
      const code = error?.code ?? 'pool_renew_failed';
      if (code === 'quota_exhausted' || code === 'auth_required') {
        await handleProfileUnusable(code);
        return { ok: false, code };
      }
      diagnostic('pool_renew_failed', { poolCode: code, profile: lease.profile });
      lease.renewAfterSeconds = Math.min(lease.renewAfterSeconds ?? 60, 15);
      scheduleRenew();
      return exited ? exitGate : { ok: false, code };
    }
    if (result.renewAfterSeconds) lease.renewAfterSeconds = result.renewAfterSeconds;
    const record = sessionState.getSession();
    if (record && result.expiresAt) {
      const expiresAt = Date.parse(result.expiresAt);
      if (Number.isFinite(expiresAt)) sessionState.setSession({ ...record, expiresAt });
    }
    if (handoff) await handoff.retireSafe();
    scheduleRenew();
    return exited ? exitGate : { ok: true };
  };
}
