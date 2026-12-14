// ES-21 checker tests. Fixtures are generated in a temp directory so
// the suite is deterministic and never depends on the repo's own
// current line counts.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  checkLineCounts,
  classifyPath,
  countLines,
  exemptionFor,
  validateConfig,
} from './check-line-counts.mjs';

const TODAY = '2026-12-14';

function lines(n, prefix = '// x') {
  return `${Array.from({ length: n }, () => prefix).join('\n')}\n`;
}

async function fixture(files) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'es21-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return root;
}

function config(overrides = {}) {
  return {
    version: 1,
    historicalMigrations: [],
    baseline: [],
    exceptions: [],
    ...overrides,
  };
}

async function run(files, cfg = config()) {
  const root = await fixture(files);
  return checkLineCounts({ root, config: cfg, today: TODAY });
}

test('countLines counts physical lines, final newline adds none', () => {
  assert.equal(countLines(''), 0);
  assert.equal(countLines('a'), 1);
  assert.equal(countLines('a\n'), 1);
  assert.equal(countLines('a\n\nb\n'), 3);
});

test('classifyPath applies ES-21 categories in precedence order', () => {
  assert.equal(classifyPath('apps/web/src/pages/TokensPage.tsx'), 'component');
  assert.equal(classifyPath('apps/web/src/hooks/use-poll.ts'), 'hook');
  assert.equal(classifyPath('apps/web/src/use-auth.tsx'), 'hook');
  assert.equal(classifyPath('apps/api/src/admin/admin.controller.ts'), 'controller');
  assert.equal(classifyPath('apps/api/src/queue/queue.service.ts'), 'service');
  assert.equal(classifyPath('apps/orca-wake/src/session-supervisor.mjs'), 'service');
  assert.equal(classifyPath('apps/hook/hook.sh'), 'service');
  assert.equal(classifyPath('packages/shared/src/message-envelope.ts'), 'shared');
  assert.equal(classifyPath('apps/web/src/lib/api.ts'), 'shared');
  assert.equal(classifyPath('scripts/relay-agent.mjs'), 'shared');
  assert.equal(classifyPath('apps/api/test/rest-mcp.e2e-spec.ts'), 'test');
  assert.equal(classifyPath('apps/api/src/queue/queue.service.spec.ts'), 'test');
  assert.equal(classifyPath('apps/api/test/m3/harness.ts'), 'test');
});

test('a tree within every ceiling passes', async () => {
  const result = await run({
    'apps/web/src/pages/HomePage.tsx': lines(250),
    'apps/api/src/a/a.controller.ts': lines(150),
    'apps/api/src/a/a.service.ts': lines(350),
    'scripts/tool.mjs': lines(400),
    'apps/api/test/a.e2e-spec.ts': lines(600),
    'docs/big.md': lines(5000, 'text'),
    'apps/api/src/data.json': lines(5000, '{}'),
  });
  assert.deepEqual(result.violations, []);
  assert.equal(result.checked, 5);
});

test('a new over-ceiling file fails with its category ceiling', async () => {
  const result = await run({
    'apps/api/src/queue/new.service.ts': lines(351),
    'apps/web/src/hooks/use-big.ts': lines(201),
  });
  assert.equal(result.violations.length, 2);
  assert.ok(result.violations.every((v) => v.kind === 'over-ceiling'));
  assert.match(result.violations[0].message, /ceiling/);
});

test('baseline file at its recorded count passes, growth fails', async () => {
  const cfg = config({
    baseline: [{ path: 'apps/api/src/queue/queue.service.ts', maxLines: 500 }],
  });
  const atBaseline = await run(
    { 'apps/api/src/queue/queue.service.ts': lines(500) },
    cfg,
  );
  assert.deepEqual(atBaseline.violations, []);

  const grown = await run(
    { 'apps/api/src/queue/queue.service.ts': lines(501) },
    cfg,
  );
  assert.equal(grown.violations.length, 1);
  assert.equal(grown.violations[0].kind, 'baseline-growth');
});

test('baseline ratchet: shrink must lower or remove the entry', async () => {
  const cfg = config({
    baseline: [{ path: 'apps/api/src/queue/queue.service.ts', maxLines: 500 }],
  });
  const shrank = await run(
    { 'apps/api/src/queue/queue.service.ts': lines(450) },
    cfg,
  );
  assert.equal(shrank.violations[0].kind, 'baseline-stale');
  assert.match(shrank.violations[0].message, /lower the baseline/);

  const withinCeiling = await run(
    { 'apps/api/src/queue/queue.service.ts': lines(350) },
    cfg,
  );
  assert.equal(withinCeiling.violations[0].kind, 'baseline-stale');
  assert.match(withinCeiling.violations[0].message, /remove the baseline/);
});

test('baseline entry for a missing file fails', async () => {
  const result = await run(
    { 'scripts/tool.mjs': lines(10) },
    config({ baseline: [{ path: 'scripts/gone.mjs', maxLines: 900 }] }),
  );
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].kind, 'missing-file');
});

test('a valid unexpired exception passes, exceeding it fails', async () => {
  const cfg = config({
    exceptions: [
      {
        path: 'packages/shared/src/envelope.ts',
        maxLines: 450,
        reason: 'split scheduled',
        owner: 'hanah',
        followUp: 'split by contract area',
        expires: '2027-01-13',
      },
    ],
  });
  const ok = await run({ 'packages/shared/src/envelope.ts': lines(450) }, cfg);
  assert.deepEqual(ok.violations, []);

  const over = await run({ 'packages/shared/src/envelope.ts': lines(451) }, cfg);
  assert.equal(over.violations[0].kind, 'exception-exceeded');
});

test('expired, incomplete and sensitive exceptions are config errors', () => {
  const errors = validateConfig(
    config({
      exceptions: [
        {
          path: 'apps/api/src/queue/queue.service.ts',
          maxLines: 900,
          reason: '',
          owner: 'hanah',
          followUp: 'split',
          expires: '2026-12-01',
        },
      ],
    }),
    TODAY,
  );
  assert.ok(errors.some((e) => e.includes('reason is required')));
  assert.ok(errors.some((e) => e.includes('expired')));
  assert.ok(errors.some((e) => e.includes('ownerApproval')));
});

test('duplicate baseline/exception entries are rejected', () => {
  const errors = validateConfig(
    config({
      baseline: [{ path: 'scripts/a.mjs', maxLines: 900 }],
      exceptions: [
        {
          path: 'scripts/a.mjs',
          maxLines: 900,
          reason: 'r',
          owner: 'o',
          followUp: 'f',
          expires: '2027-01-01',
        },
      ],
    }),
    TODAY,
  );
  assert.ok(errors.some((e) => e.includes('duplicate')));
});

test('generated, vendor, snapshot and historical migration exemptions', async () => {
  const generated =
    '// @generated by codegen\n// regenerate: pnpm codegen\n' + lines(900);
  const result = await run(
    {
      'packages/shared/src/generated.ts': generated,
      'apps/web/src/vendor/lib.js': lines(900),
      'apps/web/src/__snapshots__/snap.ts': lines(900),
      'apps/api/src/database/migrations/20261207210000-Init.ts': lines(900),
      // Header without a regeneration command is NOT exempt.
      'packages/shared/src/fake-generated.ts':
        '// @generated by hand\n' + lines(401),
    },
    config({
      historicalMigrations: [
        'apps/api/src/database/migrations/20261207210000-Init.ts',
      ],
    }),
  );
  assert.equal(result.exempt, 4);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0].path, /fake-generated/);
});

test('exemptionFor requires both generated markers', () => {
  const cfg = config();
  assert.equal(
    exemptionFor('scripts/a.mjs', '// generated-by: x\n// regenerate: y\n', cfg),
    'generated',
  );
  assert.equal(exemptionFor('scripts/a.mjs', '// @generated\n', cfg), null);
});

test('a new migration follows the shared ceiling', async () => {
  const result = await run({
    'apps/api/src/database/migrations/20270101000000-New.ts': lines(401),
  });
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].kind, 'over-ceiling');
});

test('node_modules and dist are never counted', async () => {
  const result = await run({
    'apps/api/node_modules/pkg/index.js': lines(5000),
    'apps/api/dist/main.js': lines(5000),
    'scripts/tool.mjs': lines(10),
  });
  assert.deepEqual(result.violations, []);
  assert.equal(result.checked, 1);
});
