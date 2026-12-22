import { resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { atomicJson, readCoordinator, readJson, withCoordinatorLock } from './coordinator-store.mjs';

export function createLaunchAdmission({ paths, recipient, now }) {
  const marker = resolve(paths.base, 'launch-uncertain.json');
  async function withLaunch(fn) {
    try {
      return await withCoordinatorLock({ ...paths, lock: resolve(paths.base, 'launch.lock') }, async () => {
        const attempt = readJson(resolve(paths.base, 'launch-attempt.json'));
        if (existsSync(marker) || (attempt && !['activated', 'rejected'].includes(attempt.stage))) {
          return { ok: false, code: 'launch_reconcile_required', action: 'operator_reconciliation' };
        }
        return fn();
      });
    } catch (error) {
      if (error.code !== 'coordinator_busy') throw error;
      return { ok: false, code: 'launch_reconcile_required', action: 'operator_reconciliation' };
    }
  }
  function markLaunchUncertain() {
    const state = readCoordinator(paths, recipient);
    atomicJson(marker, { version: 1, at: now(), epoch: state?.epoch ?? null,
      handle: state?.handle ?? null, attemptFile: 'launch-attempt.json' });
  }
  function recordLaunchAttempt({ stage, requestId, leaseId = null, profile = null, handle = null }) {
    const bounded = value => typeof value === 'string' && value.length <= 200 ? value : null;
    atomicJson(resolve(paths.base, 'launch-attempt.json'), {
      version: 1, at: now(), stage: ['acquiring', 'acquired', 'created', 'activated', 'rejected'].includes(stage) ? stage : 'unknown',
      requestId: bounded(requestId), leaseId: bounded(leaseId), profile: bounded(profile), handle: bounded(handle),
    });
  }
  return { withLaunch, markLaunchUncertain, recordLaunchAttempt };
}
