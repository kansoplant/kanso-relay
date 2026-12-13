import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { evaluateFallback } from '../src/fallback.mjs';

const NOW = Date.parse('2026-12-12T07:30:00.000Z');
const GRACE_MS = 60_000;

test('no pending entries -> no wake, reason no-pending', () => {
  assert.deepEqual(evaluateFallback({ entries: [], now: NOW }), {
    shouldWake: false,
    reason: 'no-pending',
    oldestAgeMs: 0,
    staleEntryIds: [],
    watcherStale: false,
  });
});

test('pending within grace -> no wake, reason within-grace', () => {
  const result = evaluateFallback({
    entries: [{ entryId: 'entry-1', pendingSince: NOW - 30_000 }],
    now: NOW,
  });
  assert.deepEqual(result, {
    shouldWake: false,
    reason: 'within-grace',
    oldestAgeMs: 30_000,
    staleEntryIds: [],
    watcherStale: false,
  });
});

test('one entry pending beyond grace -> wake, reason grace-exceeded', () => {
  const result = evaluateFallback({
    entries: [{ entryId: 'entry-1', pendingSince: NOW - 90_000 }],
    now: NOW,
  });
  assert.deepEqual(result, {
    shouldWake: true,
    reason: 'grace-exceeded',
    oldestAgeMs: 90_000,
    staleEntryIds: ['entry-1'],
    watcherStale: false,
  });
});

test('multiple stale entries -> staleEntryIds oldest first, fresh entries excluded', () => {
  const result = evaluateFallback({
    entries: [
      { entryId: 'entry-newer-stale', pendingSince: NOW - 120_000 },
      { entryId: 'entry-fresh', pendingSince: NOW - 5_000 },
      { entryId: 'entry-oldest', pendingSince: NOW - 600_000 },
      { entryId: 'entry-middle-stale', pendingSince: NOW - 300_000 },
    ],
    now: NOW,
  });
  assert.equal(result.shouldWake, true);
  assert.equal(result.reason, 'grace-exceeded');
  assert.equal(result.oldestAgeMs, 600_000);
  assert.deepEqual(result.staleEntryIds, [
    'entry-oldest',
    'entry-middle-stale',
    'entry-newer-stale',
  ]);
});

test('age exactly equal to graceMs -> not yet wake (strictly greater required)', () => {
  const result = evaluateFallback({
    entries: [{ entryId: 'entry-1', pendingSince: NOW - GRACE_MS }],
    now: NOW,
    graceMs: GRACE_MS,
  });
  assert.deepEqual(result, {
    shouldWake: false,
    reason: 'within-grace',
    oldestAgeMs: GRACE_MS,
    staleEntryIds: [],
    watcherStale: false,
  });

  const justPast = evaluateFallback({
    entries: [{ entryId: 'entry-1', pendingSince: NOW - GRACE_MS - 1 }],
    now: NOW,
    graceMs: GRACE_MS,
  });
  assert.equal(justPast.shouldWake, true);
  assert.deepEqual(justPast.staleEntryIds, ['entry-1']);
});

test('pendingSince accepts both epoch ms and ISO string', () => {
  const epoch = evaluateFallback({
    entries: [{ entryId: 'entry-epoch', pendingSince: NOW - 90_000 }],
    now: NOW,
  });
  const iso = evaluateFallback({
    entries: [
      { entryId: 'entry-iso', pendingSince: new Date(NOW - 90_000).toISOString() },
    ],
    now: NOW,
  });
  assert.equal(epoch.shouldWake, true);
  assert.equal(epoch.oldestAgeMs, 90_000);
  assert.equal(iso.shouldWake, true);
  assert.equal(iso.oldestAgeMs, 90_000);
});

test('now accepts a Date as well as epoch ms', () => {
  const result = evaluateFallback({
    entries: [{ entryId: 'entry-1', pendingSince: NOW - 90_000 }],
    now: new Date(NOW),
  });
  assert.equal(result.shouldWake, true);
  assert.equal(result.oldestAgeMs, 90_000);
});

test('unparseable pendingSince on every entry -> no wake, dedicated reason', () => {
  const result = evaluateFallback({
    entries: [
      { entryId: 'entry-bad-1', pendingSince: 'not-a-timestamp' },
      { entryId: 'entry-bad-2', pendingSince: null },
      { entryId: 'entry-bad-3', pendingSince: undefined },
      { entryId: 'entry-bad-4', pendingSince: Number.NaN },
    ],
    now: NOW,
  });
  assert.deepEqual(result, {
    shouldWake: false,
    reason: 'no-parseable-pending-timestamps',
    oldestAgeMs: 0,
    staleEntryIds: [],
    watcherStale: false,
  });
});

test('unparseable entries are skipped when other entries parse', () => {
  const result = evaluateFallback({
    entries: [
      { entryId: 'entry-bad', pendingSince: 'garbage' },
      { entryId: 'entry-stale', pendingSince: NOW - 90_000 },
      { entryId: 'entry-fresh', pendingSince: NOW - 1_000 },
    ],
    now: NOW,
  });
  assert.equal(result.shouldWake, true);
  assert.equal(result.reason, 'grace-exceeded');
  assert.equal(result.oldestAgeMs, 90_000);
  assert.deepEqual(result.staleEntryIds, ['entry-stale']);
});

test('custom graceMs is honoured', () => {
  const entries = [{ entryId: 'entry-1', pendingSince: NOW - 30_000 }];

  // 30s old: within the default 60s grace, beyond a custom 10s grace.
  assert.equal(evaluateFallback({ entries, now: NOW }).shouldWake, false);
  const custom = evaluateFallback({ entries, now: NOW, graceMs: 10_000 });
  assert.equal(custom.shouldWake, true);
  assert.equal(custom.reason, 'grace-exceeded');
  assert.deepEqual(custom.staleEntryIds, ['entry-1']);

  // A longer custom grace also suppresses a wake the default would raise.
  const old = [{ entryId: 'entry-2', pendingSince: NOW - 90_000 }];
  const longGrace = evaluateFallback({ entries: old, now: NOW, graceMs: 300_000 });
  assert.equal(longGrace.shouldWake, false);
  assert.equal(longGrace.reason, 'within-grace');
  assert.equal(longGrace.oldestAgeMs, 90_000);
});

test('automation template parses, is disabled, and is precheck-gated with a restricted prompt', async () => {
  const templateUrl = new URL('../automation/orca-automation.template.json', import.meta.url);
  const template = JSON.parse(await readFile(templateUrl, 'utf8'));

  assert.equal(template.enabled, false);
  assert.equal(template.workspace, 'Kanso_Relay');
  assert.match(template.precheck.command, /precheck/);
  assert.equal(
    template.precheck.command,
    'node apps/orca-wake/bin/orca-wake.mjs precheck',
  );
  assert.equal(template.precheck.workingDirectory, '.');
  // Prompt restricts the woken session to the Relay inbox and forbids
  // modifying the repository without a separate Owner instruction.
  assert.match(template.prompt, /Relay inbox/);
  assert.match(template.prompt, /claim/i);
  assert.match(template.prompt, /ACK/);
  assert.match(template.prompt, /do not modify the repository/i);
  assert.match(template.prompt, /Owner/);
  // The real CLI contract is verified; this remains a non-importable
  // configuration template and must stay disabled.
  assert.match(template._verified, /Orca 1\.4\.267/);
  assert.match(template._createCommand, /--disabled/);
  assert.match(template._createCommand, /--precheck/);
  assert.match(template._rollback, /disable/i);
});
