import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeliveryHealthGuard } from '../src/delivery-health-guard.mjs';

function fixture(evaluate, handoff = { deliveryGate: () => null }) {
  const rotations = [];
  const logs = [];
  const guard = createDeliveryHealthGuard({ evaluate,
    lease: () => ({ handle: 'term-test', profile: 'tk3', leaseId: 'simulated-lease' }),
    knownTerminals: {}, handoff, autoLaunchEnabled: true,
    rotate: async (...args) => { rotations.push(args); return { code: 'coordinator_handoff_required' }; },
    diagnostic: (...args) => logs.push(args),
  });
  return { guard, rotations, logs };
}

test('an epoch fenced while Pool inspection is in flight cannot rotate or confirm held mail', async () => {
  let fenced = false;
  const h = fixture(async () => {
    await Promise.resolve();
    fenced = true;
    return { healthy: false, code: 'terminal_quota_exhausted', action: 'rotate' };
  }, { deliveryGate: () => fenced ? { ok: false, code: 'coordinator_handoff_required' } : null });
  const result = await h.guard({ handle: 'term-test', epoch: 'epoch-before', pending: true });
  assert.equal(result.code, 'coordinator_handoff_required');
  assert.equal(h.rotations.length, 0);
});

test('unknown Pool health keeps deferred delivery unconfirmed without rotation', async () => {
  const h = fixture(async () => ({ healthy: false, code: 'terminal_health_unknown', action: 'operator_reconciliation' }));
  const result = await h.guard({ handle: 'term-test', pending: true });
  assert.equal(result.ok, false);
  assert.equal(result.pending, true);
  assert.equal(result.code, 'terminal_health_unknown');
  assert.equal(h.rotations.length, 0);
});

test('age-only attention continues existing-target notification without retirement', async () => {
  const h = fixture(async () => ({ healthy: true, code: 'terminal_no_progress', action: 'deliver', attention: true }));
  assert.equal(await h.guard({ handle: 'term-test', meta: { entryId: 'simulated-entry' } }), null);
  assert.equal(h.rotations.length, 0);
  assert.equal(h.logs[0][1].action, 'notify_existing');
});
