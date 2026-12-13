// Watcher tests use a stub probe and stub inbox, plus the real wake
// registry on a tmp path. buildWakeText / evaluateFallback are the
// real pure functions from WP-B / WP-C (per CONTRACT.md interfaces).

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createWakeRegistry } from '../src/state.mjs';
import { runTick, runPrecheck } from '../src/watcher.mjs';

function fixture(t, { now = () => Date.now() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wake-watcher-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'state.json');
  return {
    statePath,
    registry: createWakeRegistry({ statePath, now }),
  };
}

function entry(overrides = {}) {
  return {
    entryId: 'entry-1',
    messageId: 'message-1',
    recipientHandle: 'muse-hanah',
    pendingSince: new Date().toISOString(),
    attemptCount: 0,
    ...overrides,
  };
}

function stubProbe(entries) {
  return async () => ({ entries });
}

function stubInbox({ fail = false } = {}) {
  const sent = [];
  return {
    sent,
    async wakeOnce({ text }) {
      if (fail) throw new Error('orca unavailable (stub)');
      sent.push(text);
      return { ok: true };
    },
  };
}

test('no pending entries -> no wake', async (t) => {
  const { registry } = fixture(t);
  const inbox = stubInbox();
  const result = await runTick({
    probe: stubProbe([]),
    inbox,
    registry,
  });
  assert.deepEqual(result, {
    probed: 0,
    woken: [],
    skippedCooldown: [],
    unavailable: false,
  });
  assert.deepEqual(inbox.sent, []);
});

test('one pending entry -> exactly one wake naming the entry', async (t) => {
  const { registry } = fixture(t);
  const inbox = stubInbox();
  const logs = [];
  const result = await runTick({
    probe: stubProbe([entry()]),
    inbox,
    registry,
    log: (line) => logs.push(line),
  });
  assert.equal(result.probed, 1);
  assert.deepEqual(result.woken, ['entry-1']);
  assert.equal(result.unavailable, false);
  assert.equal(inbox.sent.length, 1);
  assert.ok(inbox.sent[0].includes('entry-1'));
  // Logs are metadata only.
  assert.deepEqual(logs, [
    { event: 'wake-sent', entryId: 'entry-1', messageId: 'message-1' },
  ]);
});

test('duplicate polls within the cooldown still wake only once', async (t) => {
  const { registry } = fixture(t);
  const inbox = stubInbox();
  const deps = { probe: stubProbe([entry()]), inbox, registry };
  await runTick(deps);
  const second = await runTick(deps);
  const third = await runTick(deps);
  assert.equal(inbox.sent.length, 1);
  assert.deepEqual(second.woken, []);
  assert.deepEqual(second.skippedCooldown, ['entry-1']);
  assert.deepEqual(third.skippedCooldown, ['entry-1']);
});

test('Orca unavailable -> wake not recorded, next tick retries', async (t) => {
  const { registry } = fixture(t);
  const down = stubInbox({ fail: true });
  const failed = await runTick({
    probe: stubProbe([entry()]),
    inbox: down,
    registry,
  });
  assert.equal(failed.unavailable, true);
  assert.deepEqual(failed.woken, []);
  assert.deepEqual(registry.snapshot().wakes, {});

  const up = stubInbox();
  const retried = await runTick({
    probe: stubProbe([entry()]),
    inbox: up,
    registry,
  });
  assert.equal(retried.unavailable, false);
  assert.deepEqual(retried.woken, ['entry-1']);
  assert.equal(up.sent.length, 1);
});

test('definitive send failure result is not recorded and retries next tick', async (t) => {
  const { registry } = fixture(t);
  let calls = 0;
  const inbox = {
    async wakeOnce() {
      calls += 1;
      return calls === 1
        ? { ok: false, error: 'permission denied' }
        : { ok: true };
    },
  };
  const deps = { probe: stubProbe([entry()]), inbox, registry };
  const first = await runTick(deps);
  assert.equal(first.unavailable, true);
  assert.deepEqual(first.woken, []);
  assert.deepEqual(registry.snapshot().wakes, {});

  const second = await runTick(deps);
  assert.equal(second.unavailable, false);
  assert.deepEqual(second.woken, ['entry-1']);
  assert.equal(calls, 2);
});

test('probe failure propagates out of runTick', async (t) => {
  const { registry } = fixture(t);
  await assert.rejects(
    runTick({
      probe: async () => {
        throw new Error('relay down (stub)');
      },
      inbox: stubInbox(),
      registry,
    }),
    /relay down/,
  );
});

test('cooldown survives a restart (new registry instance)', async (t) => {
  const { statePath, registry } = fixture(t);
  const inbox = stubInbox();
  await runTick({ probe: stubProbe([entry()]), inbox, registry });
  assert.equal(inbox.sent.length, 1);

  const restarted = createWakeRegistry({ statePath });
  const result = await runTick({
    probe: stubProbe([entry()]),
    inbox,
    registry: restarted,
  });
  assert.equal(inbox.sent.length, 1);
  assert.deepEqual(result.skippedCooldown, ['entry-1']);
});

test('precheck within the grace period -> exit 3, no wake', async () => {
  const now = Date.now();
  const result = await runPrecheck({
    probe: stubProbe([
      entry({ pendingSince: new Date(now - 30_000).toISOString() }),
    ]),
    graceMs: 60_000,
    now,
  });
  assert.equal(result.exitCode, 3);
  assert.equal(result.shouldWake, false);
});

test('precheck past the grace period -> exit 0, wake', async () => {
  const now = Date.now();
  const result = await runPrecheck({
    probe: stubProbe([
      entry({ pendingSince: new Date(now - 120_000).toISOString() }),
    ]),
    graceMs: 60_000,
    now,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.shouldWake, true);
  assert.ok(result.oldestAgeMs >= 120_000);
});

test('precheck with an empty queue -> exit 3', async () => {
  const result = await runPrecheck({ probe: stubProbe([]) });
  assert.equal(result.exitCode, 3);
  assert.equal(result.shouldWake, false);
});

test('precheck probe error -> exit 1, does not throw', async () => {
  const result = await runPrecheck({
    probe: async () => {
      throw new Error('relay down (stub)');
    },
  });
  assert.deepEqual(result, {
    exitCode: 1,
    shouldWake: false,
    reason: 'probe-error',
    oldestAgeMs: null,
  });
});

test('runTick forwards entry/message/recipient metadata to ensureTarget', async (t) => {
  const { registry } = fixture(t);
  const seen = [];
  const result = await runTick({
    probe: async () => ({
      entries: [{
        entryId: 'entry-9',
        messageId: 'message-9',
        recipientHandle: 'codex-coordinator-ks-relay',
        pendingSince: Date.now(),
      }],
    }),
    inbox: { wakeOnce: async () => { throw new Error('must not be used'); } },
    registry,
    ensureTarget: async (args) => { seen.push(args); return { ok: true }; },
  });
  assert.deepEqual(result.woken, ['entry-9']);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].entryId, 'entry-9');
  assert.equal(seen[0].messageId, 'message-9');
  assert.equal(seen[0].recipientHandle, 'codex-coordinator-ks-relay');
  assert.match(seen[0].text, /entry-9/);
});

test('precheck: stale watcher + empty queue exits 3, no model wake', async () => {
  const result = await runPrecheck({
    probe: async () => ({ entries: [] }),
    watcherHealth: { alive: false, code: 'watcher_stale_pid' },
  });
  assert.equal(result.exitCode, 3);
  assert.equal(result.shouldWake, false);
  assert.equal(result.reason, 'watcher-stale-no-pending');
});
