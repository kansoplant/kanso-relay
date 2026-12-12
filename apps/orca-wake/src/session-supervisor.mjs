// Session supervisor (ADR-0021): account-aware wake targeting.
//
// ensureWakeTarget(text):
//   1. Exactly one valid terminal -> existing fast path wake. Pool is
//      never called; Pool/Cockpit being down cannot break this path.
//   2. No terminal + AUTO_LAUNCH off -> wake-unavailable, unchanged
//      legacy behaviour (no cooldown recorded by the watcher).
//   3. No terminal + AUTO_LAUNCH on -> Pool health -> acquire lease ->
//      validate profile -> create terminal `codex-tk N` -> activate ->
//      orchestration wake to the new handle -> renew while owned.
//   Ambiguous terminals and every other failure stay fail-closed:
//   no Pool call, no guessed profile, no terminal opened, no wake
//   success recorded, Relay entry stays pending. This layer never
//   claims or ACKs on Relay, never closes/kills a terminal, and never
//   switches Orca UI focus.
//
// The lease token lives in memory only. Non-secret session state
// (leaseId/profile/terminalRef/timestamps/rotations) is persisted so a
// restart can detect an orphan and enter reconcile-required instead
// of acquiring a duplicate terminal.

import { randomUUID } from 'node:crypto';

import { boundedFailCode } from './pool-client.mjs';

const RECONCILE_GRACE_MS = 30_000;

export function createSessionSupervisor({
  inbox,
  pool = null,
  launcher = null,
  sessionState,
  autoLaunchEnabled = false,
  consumerId = 'orca-wake',
  ttlSeconds = 120,
  maxRotations = 3,
  rotationWindowMs = 900_000,
  backoffBaseMs = 5_000,
  backoffMaxMs = 120_000,
  now = () => Date.now(),
  uuid = randomUUID,
  timers = { setTimeout, clearTimeout },
  log = () => {},
} = {}) {
  if (!inbox) throw new Error('createSessionSupervisor: inbox is required');
  if (!sessionState) {
    throw new Error('createSessionSupervisor: sessionState is required');
  }
  if (autoLaunchEnabled && (!pool || !launcher)) {
    throw new Error(
      'createSessionSupervisor: pool and launcher are required when auto-launch is enabled',
    );
  }

  // In-memory only; leaseToken must never reach disk or logs.
  let active = null; // { leaseId, leaseToken, profile, handle, renewAfterSeconds }
  let renewTimer = null;
  let inFlight = null;
  let backoffUntil = 0;
  let backoffStep = 0;
  let lastWakeText = null;
  const excludedProfiles = new Set();

  function diagnostic(code, extra = {}) {
    log({ event: 'auto-launch-diagnostic', code, ...extra });
  }

  function scheduleRenew() {
    if (!active) return;
    if (renewTimer) timers.clearTimeout(renewTimer);
    const delayMs = Math.max(1_000, (active.renewAfterSeconds ?? 60) * 1000);
    renewTimer = timers.setTimeout(() => {
      renewOnce().catch(() => {});
    }, delayMs);
    if (typeof renewTimer?.unref === 'function') renewTimer.unref();
  }

  function stopRenew() {
    if (renewTimer) timers.clearTimeout(renewTimer);
    renewTimer = null;
  }

  async function failLeaseQuietly(lease, code) {
    try {
      await pool.fail({
        leaseId: lease.leaseId,
        leaseToken: lease.leaseToken,
        failureCode: boundedFailCode(code),
      });
    } catch {
      diagnostic('pool_fail_report_failed', { profile: lease.profile });
    }
  }

  async function terminalExited(handle) {
    try {
      const handles = await launcher.listHandles();
      return !handles.includes(handle);
    } catch {
      // Cannot prove exit: treat as still alive (fail-closed).
      return false;
    }
  }

  async function handleProfileUnusable(code) {
    const lease = active;
    if (!lease) return;
    excludedProfiles.add(lease.profile);
    diagnostic(code, { profile: lease.profile });
    await failLeaseQuietly(lease, code);
    const exited = await terminalExited(lease.handle);
    active = null;
    stopRenew();
    if (!exited) {
      // Replacement only after the old terminal exited/quiesced.
      // Keep the session record so reconcile stays visible; the
      // pending Relay entry remains for the next tick.
      diagnostic('replacement_waiting_terminal_exit', {
        profile: lease.profile,
      });
      return;
    }
    sessionState.clearSession();
    if (lastWakeText) {
      // Bounded by the rotation budget inside launchAndWake.
      await launchAndWake(lastWakeText);
    }
  }

  // Refresh Pool quota/auth state and inspect the leased profile.
  // Returns a bounded unusable code (quota_exhausted/auth_required)
  // or null. Inspection failure is diagnostic only: the lease renew
  // still proceeds so a Pool hiccup cannot strand a live terminal.
  async function inspectLeasedProfile() {
    if (!active || typeof pool.refresh !== 'function' || typeof pool.profile !== 'function') {
      return null;
    }
    try {
      await pool.refresh();
      const inspected = await pool.profile(active.profile);
      if (inspected?.status === 'quota_exhausted' || inspected?.status === 'auth_required') {
        return inspected.status;
      }
      return null;
    } catch (error) {
      diagnostic('pool_profile_inspect_failed', {
        poolCode: error?.code ?? 'pool_inspect_failed',
        profile: active.profile,
      });
      return null;
    }
  }

  async function renewOnce() {
    if (!active) return { ok: false, code: 'no_active_lease' };
    const unusable = await inspectLeasedProfile();
    if (unusable) {
      await handleProfileUnusable(unusable);
      return { ok: false, code: unusable };
    }
    let result;
    try {
      result = await pool.renew({
        leaseId: active.leaseId,
        leaseToken: active.leaseToken,
        ttlSeconds,
      });
    } catch (error) {
      const code = error?.code ?? 'pool_renew_failed';
      if (code === 'quota_exhausted' || code === 'auth_required') {
        await handleProfileUnusable(code);
        return { ok: false, code };
      }
      diagnostic('pool_renew_failed', { poolCode: code, profile: active.profile });
      // Retry sooner than the normal renew cadence; the lease TTL is
      // the hard bound and Pool remains the source of truth.
      active.renewAfterSeconds = Math.min(active.renewAfterSeconds ?? 60, 15);
      scheduleRenew();
      return { ok: false, code };
    }
    if (result.renewAfterSeconds) {
      active.renewAfterSeconds = result.renewAfterSeconds;
    }
    const record = sessionState.getSession();
    if (record && result.expiresAt) {
      const expiresAt = Date.parse(result.expiresAt);
      if (Number.isFinite(expiresAt)) {
        sessionState.setSession({ ...record, expiresAt });
      }
    }
    // Exit detection after a successful renew: if our terminal is
    // gone, release the lease so the profile returns to the pool and
    // the next pending entry can launch fresh. Never close/kill
    // anything ourselves.
    if (await terminalExited(active.handle)) {
      const lease = active;
      active = null;
      stopRenew();
      sessionState.clearSession();
      try {
        await pool.release({
          leaseId: lease.leaseId,
          leaseToken: lease.leaseToken,
          outcome: 'completed',
        });
      } catch {
        diagnostic('pool_release_failed', { profile: lease.profile });
      }
      diagnostic('terminal_exited_lease_released', { profile: lease.profile });
      return { ok: false, code: 'terminal_exited' };
    }
    scheduleRenew();
    return { ok: true };
  }

  function notePoolFailure(code) {
    const delay = Math.min(backoffMaxMs, backoffBaseMs * 2 ** backoffStep);
    backoffStep += 1;
    backoffUntil = now() + delay;
    diagnostic(code, { retryInMs: delay });
  }

  async function launchAndWake(text) {
    // Restart reconcile: a persisted session without an in-memory
    // lease token means a previous process may still own a terminal /
    // lease. Never acquire a duplicate; wait for the orphan lease to
    // expire (TTL + grace) or for manual reconcile.
    const record = sessionState.getSession();
    if (record && !active) {
      const expired =
        record.expiresAt != null &&
        now() > record.expiresAt + RECONCILE_GRACE_MS;
      if (!expired) {
        diagnostic('reconcile_required', { profile: record.profile });
        return { ok: false, code: 'reconcile_required' };
      }
      sessionState.clearSession();
      diagnostic('orphan_session_expired_cleared', { profile: record.profile });
    }

    const rotations = sessionState.rotationsInWindow(rotationWindowMs, now());
    if (rotations.length >= maxRotations) {
      diagnostic('rotation_limit_reached', {
        rotations: rotations.length,
        maxRotations,
      });
      return { ok: false, code: 'rotation_limit_reached' };
    }
    if (now() < backoffUntil) {
      return { ok: false, code: 'pool_backoff' };
    }

    let lease;
    try {
      const health = await pool.health();
      if (!health.ok) throw Object.assign(new Error('pool unhealthy'), { code: 'pool_unhealthy' });
      lease = await pool.acquire({
        consumerId,
        requestId: uuid(),
        purpose: 'relay-wake',
        excludeProfiles: [...excludedProfiles],
        ttlSeconds,
      });
    } catch (error) {
      const code = error?.code ?? 'pool_acquire_failed';
      notePoolFailure(code);
      return { ok: false, code };
    }
    backoffStep = 0;
    backoffUntil = 0;
    sessionState.recordRotation(now());

    let handle;
    try {
      ({ handle } = await launcher.launch({
        launcherProfile: lease.launcherProfile,
        title: 'KANSO Relay agent',
      }));
    } catch (error) {
      await failLeaseQuietly(lease, 'terminal_launch_failed');
      diagnostic('terminal_launch_failed', {
        profile: lease.profile,
        code: error?.code ?? 'terminal_launch_failed',
      });
      return { ok: false, code: 'terminal_launch_failed' };
    }

    const acquiredAt = now();
    const expiresAt = lease.expiresAt ? Date.parse(lease.expiresAt) : null;
    sessionState.setSession({
      leaseId: lease.leaseId,
      profile: lease.profile,
      terminalRef: handle,
      acquiredAt,
      expiresAt: Number.isFinite(expiresAt)
        ? expiresAt
        : acquiredAt + ttlSeconds * 1000,
    });

    try {
      await pool.activate({
        leaseId: lease.leaseId,
        leaseToken: lease.leaseToken,
        terminalRef: handle,
      });
    } catch (error) {
      const code = error?.code ?? 'pool_activate_failed';
      if (code === 'quota_exhausted' || code === 'auth_required') {
        excludedProfiles.add(lease.profile);
      }
      await failLeaseQuietly(lease, 'terminal_launch_failed');
      sessionState.clearSession();
      diagnostic('pool_activate_failed', { profile: lease.profile, poolCode: code });
      return { ok: false, code: 'terminal_launch_failed' };
    }

    const wake = await inbox.sendWake({ handle, text });
    if (wake?.ok !== true) {
      await failLeaseQuietly(lease, 'terminal_launch_failed');
      sessionState.clearSession();
      diagnostic('wake_delivery_failed', { profile: lease.profile });
      return { ok: false, code: 'terminal_launch_failed' };
    }

    active = {
      leaseId: lease.leaseId,
      leaseToken: lease.leaseToken,
      profile: lease.profile,
      handle,
      renewAfterSeconds: lease.renewAfterSeconds,
    };
    scheduleRenew();
    log({ event: 'auto-launch-wake-sent', profile: lease.profile, handle });
    return { ok: true, via: 'launched', handle, profile: lease.profile };
  }

  async function ensureWakeTargetInner({ text } = {}) {
    lastWakeText = text;
    let target = null;
    try {
      target = await inbox.resolveTarget();
    } catch (error) {
      if (error?.code !== 'no_terminal') {
        // Ambiguous or Orca unavailable: fail-closed, never launch.
        diagnostic(error?.code ?? 'orca_unavailable');
        return { ok: false, code: error?.code ?? 'orca_unavailable' };
      }
    }
    if (target) {
      // Fast path: exactly one valid terminal. Pool is not called.
      const wake = await inbox.wakeOnce({ text });
      if (wake?.ok === true) {
        return { ok: true, via: 'existing', handle: wake.handle ?? target.handle };
      }
      return { ok: false, code: 'wake_unavailable' };
    }
    if (!autoLaunchEnabled) {
      return { ok: false, code: 'wake_unavailable' };
    }
    return launchAndWake(text);
  }

  return {
    /**
     * Resolve a wake target and deliver one wake. Concurrent calls
     * for this workspace share one in-flight attempt, so two ticks
     * can never open two terminals or acquire two leases.
     */
    ensureWakeTarget({ text } = {}) {
      if (inFlight) return inFlight;
      inFlight = ensureWakeTargetInner({ text }).finally(() => {
        inFlight = null;
      });
      return inFlight;
    },

    /** Renew the active lease once (also driven by the renew timer). */
    renewOnce,

    /** Graceful shutdown: release the active lease, stop renewing. */
    async shutdown() {
      stopRenew();
      if (!active) return { released: false };
      const lease = active;
      active = null;
      sessionState.clearSession();
      try {
        await pool.release({
          leaseId: lease.leaseId,
          leaseToken: lease.leaseToken,
          outcome: 'adapter_shutdown',
        });
        return { released: true };
      } catch {
        diagnostic('pool_release_failed', { profile: lease.profile });
        return { released: false };
      }
    },

    /** Non-secret status for diagnose/tests. */
    status() {
      return {
        autoLaunchEnabled,
        activeProfile: active?.profile ?? null,
        activeHandle: active?.handle ?? null,
        excludedProfiles: [...excludedProfiles],
        rotationsInWindow: sessionState.rotationsInWindow(
          rotationWindowMs,
          now(),
        ).length,
        reconcileRequired: Boolean(sessionState.getSession() && !active),
      };
    },
  };
}
