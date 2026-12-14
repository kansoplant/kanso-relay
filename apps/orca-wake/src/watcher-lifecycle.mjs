// Watcher lifecycle: PID validation, stale-PID cleanup decision,
// heartbeat freshness, and bounded restart policy.
//
// Incident 2026-12-13: the watcher process died but its PID file
// remained, so AUTO_LAUNCH_ENABLED=true had no effect and wakes were
// silently absorbed nowhere. A PID file is never proof of life: the
// process must exist AND its heartbeat must be fresh.

export const DEFAULT_HEARTBEAT_STALE_MS = 120_000;
export const DEFAULT_RESTART_MAX = 5;
export const DEFAULT_RESTART_WINDOW_MS = 900_000;

/** Parse a PID/heartbeat record; returns null on any malformed input. */
export function parseWatcherRecord(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const pid = Number(parsed.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const heartbeatAt = Number(parsed.heartbeatAt);
  return {
    pid,
    startedAt: Number.isFinite(Number(parsed.startedAt))
      ? Number(parsed.startedAt)
      : null,
    heartbeatAt: Number.isFinite(heartbeatAt) ? heartbeatAt : null,
    workspacePath:
      typeof parsed.workspacePath === 'string' ? parsed.workspacePath : null,
    recipientHandle:
      typeof parsed.recipientHandle === 'string'
        ? parsed.recipientHandle
        : null,
    instanceName:
      typeof parsed.instanceName === 'string' ? parsed.instanceName : null,
    processIdentity:
      typeof parsed.processIdentity === 'string'
        ? parsed.processIdentity
        : null,
  };
}

/**
 * Decide watcher liveness from its record.
 * @returns {{ alive: boolean, code: 'alive'|'watcher_missing'|'watcher_stale_pid'|'watcher_stale_heartbeat', cleanupStalePid: boolean }}
 */
export function evaluateWatcherLiveness({
  record = null,
  processAlive = false,
  now = Date.now(),
  heartbeatStaleMs = DEFAULT_HEARTBEAT_STALE_MS,
  expectedWorkspacePath = null,
  expectedRecipientHandle = null,
  expectedInstanceName = null,
  observedProcessIdentity = null,
  requireExactIdentity = false,
} = {}) {
  const parsed = parseWatcherRecord(record);
  if (!parsed) {
    return { alive: false, code: 'watcher_missing', cleanupStalePid: false };
  }
  // Identity validation: a record for another instance/workspace/recipient,
  // or a PID reused by a different process, is not this watcher.
  const workspaceExact = expectedWorkspacePath != null &&
    parsed.workspacePath === expectedWorkspacePath;
  const recipientExact = expectedRecipientHandle != null &&
    parsed.recipientHandle === expectedRecipientHandle;
  const instanceExact = expectedInstanceName != null &&
    parsed.instanceName === expectedInstanceName;
  const processIdentityExact = observedProcessIdentity != null &&
    parsed.processIdentity === observedProcessIdentity;
  if (
    (requireExactIdentity && (
      !workspaceExact || !recipientExact || !processIdentityExact ||
      (expectedInstanceName != null && !instanceExact)
    )) ||
    (!requireExactIdentity && (
      (expectedWorkspacePath != null && !workspaceExact) ||
      (expectedRecipientHandle != null && !recipientExact) ||
      (expectedInstanceName != null && !instanceExact) ||
      (observedProcessIdentity != null && !processIdentityExact)
    ))
  ) {
    return {
      alive: false,
      code: 'watcher_identity_mismatch',
      cleanupStalePid: true,
    };
  }
  if (processAlive !== true) {
    return { alive: false, code: 'watcher_stale_pid', cleanupStalePid: true };
  }
  if (
    parsed.heartbeatAt == null ||
    now - parsed.heartbeatAt > heartbeatStaleMs
  ) {
    return {
      alive: false,
      code: 'watcher_stale_heartbeat',
      cleanupStalePid: true,
    };
  }
  return { alive: true, code: 'alive', cleanupStalePid: false };
}

/**
 * Build the sole watcher-health snapshot accepted by the delivery gate.
 * The observed identity must come from the supervising process, never
 * be reconstructed from the PID record being validated.
 */
export function createWatcherHealthSnapshot({
  record,
  processAlive = false,
  observedProcessIdentity = null,
  expectedWorkspacePath,
  expectedRecipientHandle,
  expectedInstanceName = null,
  now = Date.now(),
  heartbeatStaleMs = DEFAULT_HEARTBEAT_STALE_MS,
} = {}) {
  const parsed = parseWatcherRecord(record);
  const liveness = evaluateWatcherLiveness({
    record,
    processAlive,
    observedProcessIdentity,
    expectedWorkspacePath,
    expectedRecipientHandle,
    expectedInstanceName,
    now,
    heartbeatStaleMs,
    requireExactIdentity: true,
  });
  return {
    ...liveness,
    liveProcess: processAlive === true,
    freshHeartbeat: Boolean(
      parsed?.heartbeatAt != null && now - parsed.heartbeatAt <= heartbeatStaleMs,
    ),
    workspaceExact: Boolean(
      expectedWorkspacePath != null && parsed?.workspacePath === expectedWorkspacePath,
    ),
    recipientExact: Boolean(
      expectedRecipientHandle != null && parsed?.recipientHandle === expectedRecipientHandle,
    ),
    instanceExact: Boolean(
      expectedInstanceName != null && parsed?.instanceName === expectedInstanceName,
    ),
    processIdentityExact: Boolean(
      observedProcessIdentity != null &&
      parsed?.processIdentity === observedProcessIdentity,
    ),
  };
}

/** Bounded exponential restart delay: 5s, 10s, 20s, ... capped 120s. */
export function restartDelayMs(attempt, { baseMs = 5_000, maxMs = 120_000 } = {}) {
  const n = Math.max(0, Math.floor(Number(attempt) || 0));
  return Math.min(maxMs, baseMs * 2 ** n);
}

/**
 * Restart policy decision for the supervising service/Scheduled Task:
 * restart a stale watcher with backoff, but stop after
 * DEFAULT_RESTART_MAX restarts inside the window and surface for
 * operator reconciliation instead of looping forever.
 */
export function evaluateRestartPolicy({
  liveness,
  restartTimestamps = [],
  now = Date.now(),
  maxRestarts = DEFAULT_RESTART_MAX,
  windowMs = DEFAULT_RESTART_WINDOW_MS,
} = {}) {
  if (liveness?.alive === true) {
    return { restart: false, code: 'watcher_alive', delayMs: 0 };
  }
  const recent = restartTimestamps.filter(
    (at) => typeof at === 'number' && now - at < windowMs,
  );
  if (recent.length >= maxRestarts) {
    return {
      restart: false,
      code: 'restart_limit_reached',
      delayMs: 0,
      action: 'operator_reconciliation',
    };
  }
  return {
    restart: true,
    code: liveness?.code ?? 'watcher_missing',
    delayMs: restartDelayMs(recent.length),
    cleanupStalePid: liveness?.cleanupStalePid === true,
  };
}

/**
 * Supervisor-owned restart ledger. `decide` is a pure observation:
 * callers must explicitly invoke `recordActualRestart` only after a
 * restart has really occurred. Restart timestamps are persisted by
 * the supervisor, never supplied by the watcher being evaluated, so
 * the bound cannot be bypassed by passing an empty list. Identity is
 * validated independently here:
 * instance (when configured), workspace, recipient and process identity must
 * all match exactly;
 * any missing/mismatched field fails closed.
 */
export function createRestartLedger({ recordRestart, restartsInWindow, maxRestarts = DEFAULT_RESTART_MAX, windowMs = DEFAULT_RESTART_WINDOW_MS, now = () => Date.now() } = {}) {
  return {
    decide({ liveness, record, expectedWorkspacePath, expectedRecipientHandle, expectedInstanceName = null, observedProcessIdentity }) {
      const parsed = parseWatcherRecord(record);
      const identityOk = parsed && expectedWorkspacePath != null && parsed.workspacePath === expectedWorkspacePath
        && expectedRecipientHandle != null && parsed.recipientHandle === expectedRecipientHandle
        && (expectedInstanceName == null || parsed.instanceName === expectedInstanceName)
        && observedProcessIdentity != null && parsed.processIdentity === observedProcessIdentity;
      if (parsed && !identityOk) {
        return { restart: false, code: 'watcher_identity_mismatch', action: 'operator_reconciliation', cleanupStalePid: true };
      }
      const recent = restartsInWindow ? restartsInWindow(windowMs, now()) : [];
      const decision = evaluateRestartPolicy({ liveness, restartTimestamps: recent, now: now(), maxRestarts, windowMs });
      return { ...decision, restartsInWindow: recent.length };
    },
    recordActualRestart(at = now()) {
      if (recordRestart) recordRestart(at);
    },
  };
}
