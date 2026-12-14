// Session supervisor (ADR-0021): account-aware wake targeting.
//
// ensureWakeTarget(text):
//   1. Exactly one adapter-owned healthy terminal -> existing fast path
//      wake. An unowned terminal is never trusted or woken. With
//      auto-launch enabled it is bypassed in favour of a freshly leased,
//      adapter-owned terminal; with auto-launch off it fails closed.
//   2. No terminal + AUTO_LAUNCH off -> wake-unavailable, unchanged
//      legacy behaviour (no cooldown recorded by the watcher).
//   3. No terminal + AUTO_LAUNCH on -> Pool health -> acquire lease ->
//      validate profile -> create terminal
//      `codex-tk N -c check_for_update_on_startup=false` -> activate ->
//      readiness gate -> orchestration wake to the new handle ->
//      renew while owned. Automated terminals disable the startup
//      update prompt (updates are centrally managed); the adapter
//      never auto-answers an update menu. A held orchestration
//      receipt (recipient_delivery_held) or an action-required
//      terminal is NOT delivery and NOT proof a turn started: the
//      wake stays pending, no cooldown is recorded, and later ticks
//      re-check readiness without sending duplicate mail.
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
import { createHealthSnapshotProvider, createHeldDeliveryStateMachine } from './health-gate.mjs';
import { createRestartLedger, evaluateWatcherLiveness } from './watcher-lifecycle.mjs';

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
  initialExcludedProfiles = [],
  backoffBaseMs = 5_000,
  backoffMaxMs = 120_000,
  readinessTimeoutMs = 60_000,
  // Bounded registration grace: a launched handle never yet observed
  // in `worktree ps` is unknown/not-yet-registered for this long after
  // terminal create, NOT exited. Exit is classified only after prior
  // presence was observed, or once this grace expires with the handle
  // still absent. Default 30s (inside the 60s readiness timeout).
  registrationGraceMs = 30_000,
  readinessPollMs = 1_000,
  pendingDeliveryTimeoutMs = 900_000,
  // Explicit routing: recipient handle -> exact canonical workspace
  // (workspacePath is enforced by inbox/launcher exact matching).
  // A wake for another recipient fails closed; never guess the
  // active worktree/terminal.
  recipientHandle = null,
  workspacePath = null,
  // Operator-reconciled legacy terminals: { [handle]: profile }.
  // Unregistered pre-existing terminals fail closed under auto-launch.
  knownTerminals = {},
  // Wake delivered with no claim/ACK progress beyond this is unhealthy.
  noProgressMs = 300_000,
  // Sole validated liveness snapshot for the hosting watcher process.
  // It must cover live process, fresh heartbeat, exact workspace,
  // exact recipient and independently observed process identity.
  getWatcherHealthSnapshot = () => null,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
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
  let lastWakeMeta = {};
  // Newly launched terminal whose wake is not yet proven delivered:
  // { handle, profile, mailSent, since }. While set, ticks re-check
  // readiness only — never duplicate mail, never a second launch.
  let pendingDelivery = null;
  // Per-handle startup observation: { launchedAt, seenPresent }.
  const observations = new Map();
  // Wake deliveries by entry/message ID for no-progress detection.
  // IDs only, never content. Pruned to the rotation window.
  const deliveries = new Map();
  function recordDelivery(key, handle) {
    if (!key) return;
    deliveries.set(key, { handle, at: now() });
    for (const [k, v] of deliveries) {
      if (now() - v.at > rotationWindowMs) deliveries.delete(k);
    }
  }

  const heldDelivery = createHeldDeliveryStateMachine({ now, noProgressMs });
  const restartLedger = createRestartLedger({
    recordRestart: (at) => sessionState.recordRestart?.(at),
    restartsInWindow: (w, at) => sessionState.restartsInWindow?.(w, at) ?? [],
    now,
  });
  const healthProvider = createHealthSnapshotProvider({
    getWatcherHealthSnapshot,
    now,
    noProgressMs,
    readStatus: async (handle) => {
      if (!launcher) return 'unknown';
      const st = await readTerminalStatus(handle);
      return st === 'unavailable' || st === 'error' ? 'unknown' : st;
    },
    inspectQuota: async (handle, { adapterManaged, profile, leaseId }) => {
      if (adapterManaged === true && profile) {
        return {
          status: await inspectPoolProfile(profile, leaseId),
          source: 'pool',
        };
      }
      // Operator registration supplies routing/profile identity only.
      // Never synthesize availability for a legacy terminal.
      return {
        status: 'unknown',
        source: knownTerminals[handle] ? 'operator_registration' : 'unknown',
      };
    },
  });

  function noteLaunched(handle) {
    observations.set(handle, { launchedAt: now(), seenPresent: false });
  }

  function markSeen(handle) {
    const obs = observations.get(handle);
    if (obs) obs.seenPresent = true;
    else observations.set(handle, { launchedAt: now(), seenPresent: true });
  }

  // Absent from ps/list: 'absent' (keep waiting) only while never
  // seen and inside the registration grace; otherwise 'exited'.
  function classifyAbsent(handle) {
    const obs = observations.get(handle);
    if (obs && !obs.seenPresent && now() - obs.launchedAt < registrationGraceMs) {
      return 'absent';
    }
    return 'exited';
  }
  // Operator-supplied exclusions are scoped to this watcher/consumer and
  // sent through Pool's existing acquire contract. They do not disable a
  // shared profile globally. Runtime failures add to the same bounded set.
  const excludedProfiles = new Set(initialExcludedProfiles);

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
      if (handles.includes(handle)) {
        markSeen(handle);
        return false;
      }
      return classifyAbsent(handle) === 'exited';
    } catch {
      // Cannot prove exit: treat as still alive (fail-closed).
      return false;
    }
  }

  async function handleProfileUnusable(code) {
    const lease = active;
    if (!lease) return;
    if (pendingDelivery?.handle === lease.handle) pendingDelivery = null;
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
      await launchAndWake(lastWakeText, lastWakeMeta);
    }
  }

  // Refresh Pool quota/auth state and inspect the leased profile.
  // Returns a bounded unusable code (quota_exhausted/auth_required)
  // or null. Inspection failure is diagnostic only: the lease renew
  // still proceeds so a Pool hiccup cannot strand a live terminal.
  async function inspectPoolProfile(
    profile = active?.profile,
    expectedLeaseId = active?.leaseId,
  ) {
    if (!profile || typeof pool?.refresh !== 'function' || typeof pool?.profile !== 'function') {
      return 'unknown';
    }
    try {
      await pool.refresh();
      const inspected = await pool.profile(profile);
      const status = typeof inspected?.status === 'string'
        ? inspected.status
        : 'unknown';
      if (status !== 'in_use') return status;
      // Pool exposes a leased profile as `in_use`. That can be healthy
      // only for this exact live lease; another consumer's lease (or a
      // missing/malformed identity) must never authorize delivery.
      if (
        expectedLeaseId &&
        inspected?.leaseId === expectedLeaseId &&
        (inspected?.leasePhase === 'reserved' || inspected?.leasePhase === 'active')
      ) {
        return 'available';
      }
      diagnostic('pool_profile_lease_unverified', { profile });
      return 'unknown';
    } catch (error) {
      diagnostic('pool_profile_inspect_failed', {
        poolCode: error?.code ?? 'pool_inspect_failed',
        profile,
      });
      return 'unknown';
    }
  }

  async function renewOnce() {
    if (!active) return { ok: false, code: 'no_active_lease' };
    const inspected = await inspectPoolProfile();
    const unusable = inspected === 'quota_exhausted' || inspected === 'auth_required' ? inspected : null;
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

  async function readTerminalStatus(handle) {
    if (!launcher || typeof launcher.terminalStatus !== 'function') {
      return 'unavailable';
    }
    try {
      const status = await launcher.terminalStatus(handle);
      if (status === 'absent' || status === 'exited') {
        // 'exited' from a status surface is only absence evidence;
        // the grace/prior-presence rule decides when exit is possible,
        // then the scoped terminal list must corroborate it. Real Orca
        // can keep a live PTY at a trust/startup screen without exposing
        // an agents[] row in `worktree ps` even after registration grace.
        // Rotating in that state would strand a live terminal and lease.
        const classified = classifyAbsent(handle);
        if (classified !== 'exited') return classified;
        return (await terminalExited(handle)) ? 'exited' : 'absent';
      }
      if (['ready', 'started', 'blocked', 'unknown', 'quota_exhausted'].includes(status)) {
        // A classified row means the handle is registered in ps.
        markSeen(handle);
        return status;
      }
      return 'unknown';
    } catch {
      return 'error';
    }
  }

  // Readiness gate for a newly launched terminal: wait until the TUI
  // reports tui-idle/agent-ready before sending. 'blocked'
  // (action-required, e.g. an interactive menu) keeps waiting and is
  // never auto-answered. If the status surface never reports a known
  // status, fall through to the send and let the receipt decide —
  // a held receipt then keeps the wake pending (see below).
  async function waitForReady(handle) {
    const deadline = now() + readinessTimeoutMs;
    let sawKnownStatus = false;
    for (;;) {
      const status = await readTerminalStatus(handle);
      if (status === 'unavailable') return 'unknown';
      if (status === 'ready' || status === 'started') return 'ready';
      if (status === 'exited') return 'exited';
      if (status === 'blocked') sawKnownStatus = true;
      // 'absent' inside registration grace: keep polling; it is not
      // exit and must not trigger fail/rotation/replacement.
      if (now() >= deadline) {
        if (status === 'absent') return 'absent';
        return sawKnownStatus ? 'blocked' : 'unknown';
      }
      await sleep(Math.min(readinessPollMs, Math.max(0, deadline - now())));
    }
  }

  function adoptActiveLease(lease, handle) {
    active = {
      leaseId: lease.leaseId,
      leaseToken: lease.leaseToken,
      profile: lease.profile,
      handle,
      renewAfterSeconds: lease.renewAfterSeconds,
    };
    scheduleRenew();
  }

  async function evaluateTargetHealth({
    handle,
    profile,
    adapterManaged,
    leaseId = null,
    deliveryKey = null,
  }) {
    const prior = deliveryKey ? deliveries.get(deliveryKey) : null;
    return healthProvider.evaluate({
      handle,
      workspaceExact: true,
      profileKnown: Boolean(profile),
      adapterManaged,
      profile,
      leaseId,
      lastWakeAt: prior && prior.handle === handle ? prior.at : null,
      lastProgressAt: null,
    });
  }

  // Send the wake to a newly launched, ready terminal and classify
  // the outcome. Held mail stays pending under the live lease.
  async function deliverToLaunched(lease, handle, text, meta = {}) {
    const gate = await evaluateTargetHealth({
      handle,
      profile: lease.profile,
      adapterManaged: true,
      leaseId: lease.leaseId,
      deliveryKey: meta.entryId ?? meta.messageId ?? null,
    });
    if (!gate.healthy) {
      diagnostic(gate.code, { profile: lease.profile, action: gate.action });
      if (gate.action === 'rotate') {
        excludedProfiles.add(lease.profile);
        await failLeaseQuietly(lease, gate.code);
        sessionState.clearSession();
        return launchAndWake(text, meta);
      }
      // The gate failed before delivery. Preserve the terminal and
      // relinquish this lease so no unverified target absorbs a wake,
      // but retain its non-secret session record through its bounded
      // expiry/grace. A later tick must reconcile rather than launch a
      // second terminal beside this unverified one.
      await failLeaseQuietly(lease, 'terminal_launch_failed');
      return { ok: false, code: gate.code, action: gate.action };
    }
    const wake = await inbox.sendWake({ handle, text });
    if (wake?.held === true || wake?.code === 'recipient_delivery_held') {
      markSeen(handle);
      adoptActiveLease(lease, handle);
      pendingDelivery = { handle, profile: lease.profile, mailSent: true, since: now() };
      diagnostic('recipient_delivery_held', { profile: lease.profile });
      return { ok: false, code: 'recipient_delivery_held', pending: true, handle };
    }
    if (wake?.ok !== true) {
      await failLeaseQuietly(lease, 'terminal_launch_failed');
      sessionState.clearSession();
      diagnostic('wake_delivery_failed', {
        profile: lease.profile,
        orcaCode: wake?.code ?? 'orca_send_failed',
      });
      return { ok: false, code: 'terminal_launch_failed' };
    }
    markSeen(handle);
    adoptActiveLease(lease, handle);
    pendingDelivery = null;
    recordDelivery(meta.entryId ?? meta.messageId ?? null, handle);
    log({ event: 'auto-launch-wake-sent', profile: lease.profile, handle });
    return { ok: true, via: 'launched', handle, profile: lease.profile };
  }

  // Re-check a pending launched-terminal wake. Never sends duplicate
  // mail: if mail was already stored held, only a ready/started
  // terminal proves delivery. If mail was never sent (terminal was
  // action-required at the gate), send exactly once once ready.
  async function recheckPendingDelivery(text, meta = {}) {
    const pending = pendingDelivery;
    if (now() - pending.since > pendingDeliveryTimeoutMs) {
      const lease = active;
      pendingDelivery = null;
      active = null;
      stopRenew();
      sessionState.clearSession();
      if (lease) await failLeaseQuietly(lease, 'terminal_launch_failed');
      diagnostic('pending_delivery_timeout', { profile: pending.profile });
      return { ok: false, code: 'terminal_launch_failed' };
    }
    const status = await readTerminalStatus(pending.handle);
    if (status === 'exited') {
      const lease = active;
      pendingDelivery = null;
      active = null;
      stopRenew();
      sessionState.clearSession();
      if (lease) await failLeaseQuietly(lease, 'terminal_exited_early');
      diagnostic('pending_delivery_terminal_exited', { profile: pending.profile });
      return { ok: false, code: 'terminal_exited' };
    }
    if (status === 'absent') {
      diagnostic('terminal_not_registered', { profile: pending.profile });
      return {
        ok: false,
        code: 'terminal_not_ready',
        pending: true,
        handle: pending.handle,
      };
    }
    if (pending.mailSent) {
      if (status === 'ready' || status === 'started') {
        pendingDelivery = null;
        log({
          event: 'auto-launch-wake-delivered',
          profile: pending.profile,
          handle: pending.handle,
        });
        return { ok: true, via: 'launched', handle: pending.handle, profile: pending.profile };
      }
      diagnostic('recipient_delivery_held', { profile: pending.profile });
      return {
        ok: false,
        code: 'recipient_delivery_held',
        pending: true,
        handle: pending.handle,
      };
    }
    if (status === 'ready' || status === 'started') {
      const lease = active;
      pendingDelivery = null;
      // Lease already adopted; deliverToLaunched re-adopts on success
      // or re-pends on held. Detach first so a definitive send
      // failure fails the lease exactly once.
      active = null;
      stopRenew();
      return deliverToLaunched(lease, pending.handle, text, meta);
    }
    diagnostic('terminal_not_ready', { profile: pending.profile });
    return { ok: false, code: 'terminal_not_ready', pending: true, handle: pending.handle };
  }

  // Bounded rotation for an unhealthy adapter-managed terminal:
  // fail its lease, exclude its profile, open a fresh Pool terminal
  // and redeliver the same IDs-only wake text (same message ID /
  // idempotency key in the text). Never kill/close the old terminal.
  // Rotation count is bounded inside launchAndWake
  // (maxRotations per rotationWindowMs, default 3 per 15 min).
  async function rotateUnhealthy(code, text, meta = {}) {
    const lease = active;
    if (!lease) return { ok: false, code };
    excludedProfiles.add(lease.profile);
    diagnostic(code, { profile: lease.profile, action: 'rotate' });
    await failLeaseQuietly(lease, code === 'terminal_no_progress' ? 'terminal_launch_failed' : code);
    active = null;
    stopRenew();
    sessionState.clearSession();
    return launchAndWake(text, meta);
  }

  async function launchAndWake(text, meta = {}) {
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

    noteLaunched(handle);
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

    const readiness = await waitForReady(handle);
    if (readiness === 'exited') {
      await failLeaseQuietly(lease, 'terminal_exited_early');
      sessionState.clearSession();
      diagnostic('terminal_exited_before_ready', { profile: lease.profile });
      return { ok: false, code: 'terminal_exited' };
    }
    if (readiness === 'blocked' || readiness === 'absent') {
      // Action-required (e.g. trust/update menu: never auto-answer,
      // never auto-trust) or still inside registration grace: never
      // send into it, never record a wake, never fail/rotate. Keep
      // the lease renewing and let later ticks re-check readiness.
      adoptActiveLease(lease, handle);
      pendingDelivery = { handle, profile: lease.profile, mailSent: false, since: now() };
      diagnostic(
        readiness === 'absent' ? 'terminal_not_registered' : 'terminal_not_ready',
        { profile: lease.profile },
      );
      return { ok: false, code: 'terminal_not_ready', pending: true, handle };
    }
    // 'ready', or status surface unknown: send once; a held receipt
    // keeps the wake pending instead of recording success.
    return deliverToLaunched(lease, handle, text, meta);
  }

  async function ensureWakeTargetInner({ text, entryId = null, messageId = null, recipientHandle: entryRecipient = null } = {}) {
    lastWakeText = text;
    lastWakeMeta = { entryId, messageId, recipientHandle: entryRecipient };
    const deliveryKey = entryId ?? messageId;
    // Exact routing by recipient handle: a wake addressed elsewhere
    // never lands in this workspace's terminal.
    // Exact recipient routing is mandatory: an omitted configured
    // handle (ORCA_RECIPIENT_HANDLE) or omitted entry recipient
    // fails closed, never bypasses routing.
    if (!recipientHandle || !entryRecipient) {
      diagnostic('recipient_handle_required');
      return { ok: false, code: 'recipient_handle_required', action: 'fail_closed' };
    }
    if (entryRecipient !== recipientHandle) {
      diagnostic('recipient_mismatch');
      return { ok: false, code: 'recipient_mismatch', action: 'fail_closed' };
    }
    if (pendingDelivery) {
      return recheckPendingDelivery(text, lastWakeMeta);
    }
    if (heldDelivery.current()) {
      const held = heldDelivery.current();
      const status = launcher ? await readTerminalStatus(held.handle) : 'unknown';
      const decision = heldDelivery.check({ key: deliveryKey, status });
      if (decision?.action === 'delivered') {
        recordDelivery(deliveryKey, decision.handle);
        return { ok: true, via: 'existing', handle: decision.handle, heldDelivered: true };
      }
      if (decision?.action === 'no_progress') {
        heldDelivery.clear();
        if (active && active.handle === decision.handle && autoLaunchEnabled) {
          return rotateUnhealthy('terminal_no_progress', text, lastWakeMeta);
        }
        diagnostic('terminal_no_progress', { action: 'operator_reconciliation' });
        return { ok: false, code: 'terminal_no_progress', action: 'operator_reconciliation', handle: decision.handle };
      }
      if (decision) {
        // Held mail already stored: never resend.
        return { ok: false, code: 'recipient_delivery_held', pending: true, handle: decision.handle };
      }
    }
    let target = null;
    if (active?.handle) {
      // Explicit owned target: after rotation the old terminal may
      // still be alive alongside the new one. Never re-resolve by
      // scanning live terminals (ambiguous / could pick the old,
      // unhealthy one); the adapter-owned handle is authoritative.
      target = { handle: active.handle, owned: true };
    }
    try {
      if (!target) target = await inbox.resolveTarget();
    } catch (error) {
      if (error?.code !== 'no_terminal') {
        diagnostic(error?.code ?? 'orca_unavailable');
        return { ok: false, code: error?.code ?? 'orca_unavailable' };
      }
    }
    if (target) {
      // A terminal discovered before this adapter acquired a lease is
      // unowned, even if an operator registered a profile mapping for it.
      // Do not inspect it into health, wake it, close it, or otherwise
      // treat it as a delivery target. When launching is enabled, its
      // presence must not permanently block the pending Relay entry:
      // acquire and bind a fresh Pool-owned terminal instead. Ambiguity
      // never reaches this branch (resolveTarget fails closed above).
      const adapterManaged = Boolean(active && active.handle === target.handle);
      if (!adapterManaged && autoLaunchEnabled) {
        diagnostic('unmanaged_terminal_bypassed', {
          action: 'launch_owned_target',
        });
        return launchAndWake(text, lastWakeMeta);
      }
      // Mandatory pre-delivery health gate: watcher alive, exact
      // workspace terminal identity/profile known, not
      // quota-exhausted/action-required, recent progress healthy.
      // Health gate applies to EVERY existing terminal, including
      // legacy/pre-existing ones with auto-launch off. Unknown
      // profile/status fails closed for operator reconciliation;
      // there is no legacy bypass.
      const knownProfile = adapterManaged
        ? active.profile
        : knownTerminals[target.handle] ?? null;
      {
        const gate = await evaluateTargetHealth({
          handle: target.handle,
          profile: knownProfile,
          adapterManaged,
          leaseId: adapterManaged ? active.leaseId : null,
          deliveryKey,
        });
        if (!gate.healthy) {
          if (gate.action === 'rotate') {
            return rotateUnhealthy(gate.code, text, lastWakeMeta);
          }
          if (gate.code === 'terminal_absent' && adapterManaged && autoLaunchEnabled) {
            return rotateUnhealthy('terminal_exited_early', text, lastWakeMeta);
          }
          diagnostic(gate.code, { action: gate.action });
          return { ok: false, code: gate.code, action: gate.action };
        }
      }
      // Deliver to the exact gated handle; wakeOnce would re-resolve
      // and could pick a different (old/ambiguous) live terminal.
      const wake = typeof inbox.sendWake === 'function'
        ? await inbox.sendWake({ handle: target.handle, text })
        : await inbox.wakeOnce({ text });
      if (wake?.held === true || wake?.code === 'recipient_delivery_held') {
        heldDelivery.record({ handle: target.handle, key: deliveryKey, mailSent: true });
        return { ok: false, code: 'recipient_delivery_held', pending: true, handle: target.handle };
      }
      if (wake?.ok === true) {
        recordDelivery(deliveryKey, target.handle);
        return { ok: true, via: 'existing', handle: target.handle };
      }
      return { ok: false, code: wake?.code ?? 'wake_unavailable' };
    }
    if (!autoLaunchEnabled) {
      return { ok: false, code: 'wake_unavailable' };
    }
    // Health gate before opening a new terminal is enforced inside
    // launchAndWake: Pool health, rotation bound, reconcile state.
    return launchAndWake(text, lastWakeMeta);
  }

  return {
    /**
     * Resolve a wake target and deliver one wake. Concurrent calls
     * for this workspace share one in-flight attempt, so two ticks
     * can never open two terminals or acquire two leases.
     */
    ensureWakeTarget({ text, entryId = null, messageId = null, recipientHandle: entryRecipient = null } = {}) {
      if (inFlight) return inFlight;
      inFlight = ensureWakeTargetInner({
        text,
        entryId,
        messageId,
        recipientHandle: entryRecipient,
      }).finally(() => {
        inFlight = null;
      });
      return inFlight;
    },

    /**
     * Pure watcher restart recommendation: identity is independently
     * validated and the bound reads the persisted ledger. Observation
     * never records an attempt; only an authorized supervisor that
     * actually restarts the watcher may call recordActualRestart.
     */
    watcherRestartDecision({ record, processAlive = false, observedProcessIdentity = null } = {}) {
      const liveness = evaluateWatcherLiveness({
        record, processAlive, now: now(),
        expectedWorkspacePath: workspacePath,
        expectedRecipientHandle: recipientHandle,
        observedProcessIdentity,
      });
      return restartLedger.decide({
        liveness, record,
        expectedWorkspacePath: workspacePath,
        expectedRecipientHandle: recipientHandle,
        observedProcessIdentity,
      });
    },

    /** Renew the active lease once (also driven by the renew timer). */
    renewOnce,

    /** Graceful shutdown: release the active lease, stop renewing. */
    async shutdown() {
      stopRenew();
      pendingDelivery = null;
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
        pendingDelivery: pendingDelivery
          ? { profile: pendingDelivery.profile, mailSent: pendingDelivery.mailSent }
          : null,
      };
    },
  };
}
