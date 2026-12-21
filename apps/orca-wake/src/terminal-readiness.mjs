// Exact-workspace terminal observations; missing TUI rows alone never prove exit.
export function createTerminalReadiness({ launcher, now, sleep, registrationGraceMs,
  readinessTimeoutMs, readinessPollMs }) {
  const observations = new Map();
  function noteLaunched(handle) {
    observations.set(handle, { launchedAt: now(), seenPresent: false });
  }
  function markSeen(handle) {
    const obs = observations.get(handle);
    if (obs) obs.seenPresent = true;
    else observations.set(handle, { launchedAt: now(), seenPresent: true });
  }
  function classifyAbsent(handle) {
    const obs = observations.get(handle);
    return obs && !obs.seenPresent && now() - obs.launchedAt < registrationGraceMs ? 'absent' : 'exited';
  }
  async function terminalExited(handle) {
    try {
      const handles = await launcher.listHandles();
      if (handles.includes(handle)) { markSeen(handle); return false; }
      return classifyAbsent(handle) === 'exited';
    } catch { return false; } // Unknown liveness fails closed.
  }
  async function readTerminalStatus(handle) {
    if (!launcher || typeof launcher.terminalStatus !== 'function') return 'unavailable';
    try {
      const status = await launcher.terminalStatus(handle);
      if (status === 'absent' || status === 'exited') {
        const classified = classifyAbsent(handle);
        if (classified !== 'exited') return classified;
        return (await terminalExited(handle)) ? 'exited' : 'absent';
      }
      if (['ready', 'started', 'blocked', 'unknown', 'quota_exhausted'].includes(status)) {
        markSeen(handle);
        return status;
      }
      return 'unknown';
    } catch { return 'error'; }
  }
  async function waitForReady(handle) {
    const deadline = now() + readinessTimeoutMs;
    let sawKnownStatus = false;
    for (;;) {
      const status = await readTerminalStatus(handle);
      if (status === 'unavailable') return 'unknown';
      if (status === 'ready' || status === 'started') return 'ready';
      if (status === 'exited') return 'exited';
      if (status === 'blocked') sawKnownStatus = true;
      if (now() >= deadline) {
        if (status === 'absent') return 'absent';
        return sawKnownStatus ? 'blocked' : 'unknown';
      }
      await sleep(Math.min(readinessPollMs, Math.max(0, deadline - now())));
    }
  }
  return { noteLaunched, markSeen, terminalExited, readTerminalStatus, waitForReady };
}
