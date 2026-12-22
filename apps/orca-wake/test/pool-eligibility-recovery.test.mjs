import assert from 'node:assert/strict';
import test from 'node:test';

import { createSessionSupervisor } from '../src/session-supervisor.mjs';

// Pool may reselect a recovered profile. The watcher must not veto it based
// on an earlier failure, even after multiple rotations in one process.
for (const failure of ['quota_exhausted', 'auth_required', 'launch_health']) {
  test(`Pool can reselect a recovered profile after ${failure}`, async () => {
    let time = 1_000;
    let session = null;
    let launches = 0;
    let failRenew = false;
    let terminalLive = true;
    let rejectLaunchHealth = failure === 'launch_health';
    const rotations = [];
    const calls = [];
    const failed = [];
    const sent = [];
    const supervisor = createSessionSupervisor({
      autoLaunchEnabled: true,
      recipientHandle: 'codex-coordinator-ks-relay',
      workspacePath: '/simulated/kanso-relay',
      initialExcludedProfiles: ['tk7', 'tk7'],
      noProgressMs: 100,
      now: () => time,
      timers: { setTimeout: () => ({ unref() {} }), clearTimeout() {} },
      getWatcherHealthSnapshot: () => ({ alive: true, code: 'alive' }),
      sessionState: {
        getSession: () => session,
        setSession: (value) => { session = value; },
        clearSession: () => { session = null; },
        recordRotation: (at) => rotations.push(at),
        rotationsInWindow: () => rotations,
      },
      inbox: {
        resolveTarget: async () => {
          throw Object.assign(new Error('No target'), { code: 'no_terminal' });
        },
        sendWake: async ({ handle }) => { sent.push(handle); return { ok: true }; },
      },
      launcher: {
        launch: async () => { terminalLive = true; return { handle: `term-${++launches}` }; },
        terminalStatus: async () => 'ready',
        listHandles: async () => terminalLive ? [`term-${launches}`] : [],
      },
      pool: {
        health: async () => { calls.push('health'); return { ok: true }; },
        acquire: async (args) => {
          calls.push({ acquire: args });
          // Simulate Pool's decision after recovery: same profile, new lease.
          assert.deepEqual(args.excludeProfiles, ['tk7']);
          return {
            leaseId: `lease-${calls.length}`, leaseToken: 'simulated-lease-token',
            profile: 'tk3', launcherProfile: 3, renewAfterSeconds: 60,
          };
        },
        activate: async () => {},
        refresh: async () => {},
        profile: async () => ({ status: rejectLaunchHealth ? 'quota_exhausted' : 'available' }),
        renew: async () => {
          if (failRenew) {
            terminalLive = false; // Quota/auth failure precedes the observed exit.
            throw Object.assign(new Error('Simulated failure'), { code: failure });
          }
          return { renewAfterSeconds: 60 };
        },
        fail: async (args) => { failed.push(args); rejectLaunchHealth = false; },
        release: async () => {},
      },
    });
    const wake = () => supervisor.ensureWakeTarget({
      text: 'simulated IDs only', entryId: 'simulated-entry',
      recipientHandle: 'codex-coordinator-ks-relay',
    });
    try {
      assert.equal((await wake()).ok, true);
      if (failure !== 'launch_health') {
        failRenew = true;
        assert.equal((await supervisor.renewOnce()).code, failure);
        failRenew = false;
      }
      const acquisitions = calls.filter((call) => call.acquire);
      assert.equal(acquisitions.length, 2);
      assert.deepEqual(calls, ['health', acquisitions[0], 'health', acquisitions[1]]);
      assert.equal(failed.length, 1);
      assert.equal(supervisor.status().activeProfile, 'tk3');
      assert.deepEqual(supervisor.status().excludedProfiles, ['tk7']);
      assert.deepEqual(sent, failure === 'launch_health' ? ['term-2'] : ['term-1', 'term-2']);
      // A third confirmed quota failure still cannot accumulate exclusions.
      rejectLaunchHealth = true;
      time += 101;
      assert.equal((await wake()).ok, true);
      assert.equal(calls.filter((call) => call.acquire).length, 3);
      assert.equal(failed.length, 2);
    } finally {
      await supervisor.shutdown();
    }
  });
}
