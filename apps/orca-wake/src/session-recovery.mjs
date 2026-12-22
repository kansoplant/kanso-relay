const RECONCILE_GRACE_MS = 30_000;
const SETTLED_PROFILE_STATES = new Set(['available', 'quota_exhausted', 'auth_required']);

// Disk timestamps are a lower bound, not proof that Pool released a lease.
// Query only the profile recorded for this adapter's session.
export async function confirmExpiredSession({ record, pool, now }) {
  if (!record || !Number.isFinite(record.expiresAt) || now() <= record.expiresAt + RECONCILE_GRACE_MS) {
    return { ok: false, code: 'reconcile_required' };
  }
  try {
    if (!(await pool.health()).ok) return { ok: false, code: 'pool_unhealthy' };
    const profile = await pool.profile(record.profile);
    if (profile?.status === 'in_use' || profile?.leaseId ||
        ['active', 'reserved'].includes(profile?.leasePhase)) {
      return { ok: false, code: profile?.leaseId && profile.leaseId !== record.leaseId
        ? 'orphan_lease_conflict' : 'orphan_lease_live' };
    }
    return SETTLED_PROFILE_STATES.has(profile?.status)
      ? { ok: true } : { ok: false, code: 'orphan_lease_unknown' };
  } catch (error) {
    const code = ['pool_unreachable', 'pool_auth_failed', 'pool_not_found', 'pool_conflict', 'pool_http_error']
      .includes(error.code) ? error.code : 'orphan_lease_unknown';
    return { ok: false, code };
  }
}

export async function reconcileSession({ record, handoff, pool, now }) {
  if (record) {
    if (!Number.isFinite(record.expiresAt) || now() <= record.expiresAt + RECONCILE_GRACE_MS) {
      return { ok: false, code: 'reconcile_required' };
    }
    if (handoff) {
      const settled = await confirmExpiredSession({ record, pool, now });
      if (!settled.ok) return settled;
    }
  }
  if (handoff?.recoverSession) return handoff.recoverSession(record);
  if (handoff && record?.terminalRef) return handoff.recoverBootstrap(record.terminalRef);
  return { ok: true };
}
