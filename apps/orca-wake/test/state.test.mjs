import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createWakeRegistry } from '../src/state.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wake-state-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, statePath: join(dir, 'state.json') };
}

test('shouldWake: unknown key wakes, cooldown boundary is inclusive', (t) => {
  const { statePath } = fixture(t);
  let now = 1_000_000;
  const registry = createWakeRegistry({ statePath, now: () => now });

  assert.equal(registry.shouldWake('entry-1', 300_000), true);
  registry.recordWake('entry-1');
  assert.equal(registry.shouldWake('entry-1', 300_000), false);

  now += 299_999;
  assert.equal(registry.shouldWake('entry-1', 300_000), false);
  now += 1; // exactly cooldownMs after the wake
  assert.equal(registry.shouldWake('entry-1', 300_000), true);
});

test('recordWake updates first/last/count and persists across instances', (t) => {
  const { statePath } = fixture(t);
  let now = 5_000;
  const first = createWakeRegistry({ statePath, now: () => now });
  first.recordWake('entry-1');
  now = 9_000;
  first.recordWake('entry-1');

  // A new instance on the same path simulates a watcher restart.
  const restarted = createWakeRegistry({ statePath, now: () => now });
  assert.deepEqual(restarted.snapshot(), {
    version: 1,
    wakes: {
      'entry-1': { firstWakeAt: 5_000, lastWakeAt: 9_000, count: 2 },
    },
  });
  assert.equal(restarted.shouldWake('entry-1', 300_000), false);

  // snapshot is a deep copy: mutating it must not affect the registry.
  const snap = restarted.snapshot();
  snap.wakes['entry-1'].count = 999;
  assert.equal(restarted.snapshot().wakes['entry-1'].count, 2);
});

test('prune drops entries older than the TTL and persists', (t) => {
  const { statePath } = fixture(t);
  let now = 0;
  const registry = createWakeRegistry({
    statePath,
    ttlMs: 10_000,
    now: () => now,
  });
  registry.recordWake('old-entry');
  now = 6_000;
  registry.recordWake('fresh-entry');

  now = 10_000; // old-entry is exactly ttlMs old: kept (not older)
  assert.equal(registry.prune(), 0);
  now = 10_001;
  assert.equal(registry.prune(), 1);
  assert.deepEqual(Object.keys(registry.snapshot().wakes), ['fresh-entry']);

  const restarted = createWakeRegistry({
    statePath,
    ttlMs: 10_000,
    now: () => now,
  });
  assert.deepEqual(Object.keys(restarted.snapshot().wakes), ['fresh-entry']);
});

test('corrupt state file is renamed aside and a fresh registry works', (t) => {
  const { dir, statePath } = fixture(t);
  writeFileSync(statePath, '{not json', 'utf8');

  const registry = createWakeRegistry({ statePath, now: () => 42_000 });
  assert.deepEqual(registry.snapshot(), { version: 1, wakes: {} });
  assert.equal(existsSync(`${statePath}.corrupt-42000`), true);
  assert.equal(
    readFileSync(`${statePath}.corrupt-42000`, 'utf8'),
    '{not json',
  );

  registry.recordWake('entry-1');
  assert.equal(registry.shouldWake('entry-1', 300_000), false);
  const onDisk = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(onDisk.wakes['entry-1'].count, 1);
  assert.ok(readdirSync(dir).length >= 2);
});

test('valid JSON with the wrong shape is also treated as corrupt', (t) => {
  const { statePath } = fixture(t);
  writeFileSync(statePath, JSON.stringify({ version: 99, wakes: [] }), 'utf8');
  const registry = createWakeRegistry({ statePath, now: () => 7 });
  assert.deepEqual(registry.snapshot(), { version: 1, wakes: {} });
  assert.equal(existsSync(`${statePath}.corrupt-7`), true);
});

test('state file holds IDs and timestamps only — no token, no text', (t) => {
  const { statePath } = fixture(t);
  const registry = createWakeRegistry({ statePath, now: () => 1_234 });
  registry.recordWake('entry-abc');
  const raw = readFileSync(statePath, 'utf8');
  assert.equal(raw.includes('token'), false);
  assert.equal(raw.includes('text'), false);
  assert.deepEqual(JSON.parse(raw), {
    version: 1,
    wakes: {
      'entry-abc': { firstWakeAt: 1_234, lastWakeAt: 1_234, count: 1 },
    },
  });
});

test('persist creates parent directories and leaves no tmp files', (t) => {
  const { dir } = fixture(t);
  const statePath = join(dir, 'nested', 'deeper', 'state.json');
  const registry = createWakeRegistry({ statePath, now: () => 1 });
  registry.recordWake('entry-1');
  assert.equal(existsSync(statePath), true);
  const leftovers = readdirSync(join(dir, 'nested', 'deeper')).filter(
    (name) => name.includes('.tmp-'),
  );
  assert.deepEqual(leftovers, []);
});
