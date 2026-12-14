// ES-21 checker tests. Fixtures are generated in a temp directory so
// the suite is deterministic and never depends on the repo's own
// current line counts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  checkLineCounts,
  classifyPath,
  countLines,
  exemptionFor,
  validateConfig,
  generatedFileDigest,
  vendorTreeDigest,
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
    vendorExemptions: [],
    generatedExemptions: [],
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
        created: '2026-12-14',
        expires: '2027-01-13',
        milestone: 'M7',
        milestoneDate: '2027-01-13',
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
          created: '2026-12-14',
          expires: '2027-01-01',
          milestone: 'M7',
          milestoneDate: '2027-01-13',
        },
      ],
    }),
    TODAY,
  );
  assert.ok(errors.some((e) => e.includes('duplicate')));
});

test('registered generated, vendor, snapshot and historical migration exemptions', async () => {
  const generated =
    '// @generated by codegen\n// regenerate: pnpm codegen\n' + lines(900);
  const files = {
      'packages/shared/src/generated.ts': generated,
      'apps/web/src/vendor/lib/index.js': lines(900),
      // Unregistered vendor/ path is NOT exempt (no provenance).
      'apps/web/src/vendor/handwritten/big.js': lines(401),
      'apps/web/src/__snapshots__/snap.ts': lines(900),
      'apps/api/src/database/migrations/20261207210000-Init.ts': lines(900),
      // Header without a regeneration command is NOT exempt.
      'packages/shared/src/fake-generated.ts':
        '// @generated by hand\n' + lines(401),
    };
  const root = await fixture(files);
  const digest = await vendorTreeDigest(root, 'apps/web/src/vendor/lib');
  const generatedDigest = await generatedFileDigest(root, 'packages/shared/src/generated.ts');
  const result = await checkLineCounts({ root, config: config({
      generatedExemptions: [{
        path: 'packages/shared/src/generated.ts', generator: 'codegen',
        regenerationCommand: 'pnpm codegen', sha256: generatedDigest,
      }],
      vendorExemptions: [
        {
          path: 'apps/web/src/vendor/lib',
          upstream: 'lib',
          version: '1.2.3',
          source: 'https://example.invalid/lib',
          sha256: digest,
        },
      ],
      historicalMigrations: [
        'apps/api/src/database/migrations/20261207210000-Init.ts',
      ],
    }), today: TODAY });
  assert.equal(result.exempt, 4);
  assert.equal(result.violations.length, 2);
  assert.ok(result.violations.some((v) => /fake-generated/.test(v.path)));
  assert.ok(result.violations.some((v) => /vendor\/handwritten/.test(v.path)));
});

test('generated exemption requires exact registered header metadata', () => {
  const cfg = config();
  assert.equal(
    exemptionFor('scripts/a.mjs', '// generated-by: x\n// regenerate: y\n', cfg), null,
  );
  const registered = config({ generatedExemptions: [{
    path: 'scripts/generated.mjs', generator: 'tool', regenerationCommand: 'pnpm generate',
    sha256: 'a'.repeat(64),
  }] });
  assert.equal(
    exemptionFor('scripts/generated.mjs', '// @generated by tool\n// regenerate: pnpm generate\nchanged\n', registered),
    'generated',
  );
  assert.equal(exemptionFor('scripts/generated.mjs', '// generated-by: other\n// regenerate: pnpm generate\n', registered), null);
});

test('generated registration fails closed for changed, missing, invalid and duplicate entries', async () => {
  const root = await fixture({
    'scripts/generated.mjs': '// generated-by: tool\n// regenerate: pnpm generate\n' + lines(401),
  });
  const entry = {
    path: 'scripts/generated.mjs', generator: 'tool', regenerationCommand: 'pnpm generate',
    sha256: await generatedFileDigest(root, 'scripts/generated.mjs'),
  };
  const valid = await checkLineCounts({ root, config: config({ generatedExemptions: [entry] }), today: TODAY });
  assert.deepEqual(valid.violations, []);
  await writeFile(path.join(root, entry.path), '// generated-by: tool\n// regenerate: pnpm generate\n' + lines(402));
  const changed = await checkLineCounts({ root, config: config({ generatedExemptions: [entry] }), today: TODAY });
  assert.ok(changed.violations.some((v) => v.kind === 'generated-integrity'));
  assert.ok(changed.violations.some((v) => v.kind === 'over-ceiling'));
  const errors = validateConfig(config({ generatedExemptions: [
    entry, entry, { path: '../escape.mjs', generator: '', regenerationCommand: '', sha256: 'BAD' },
  ] }), TODAY);
  assert.ok(errors.some((error) => error.includes('duplicate generated exemption')));
  assert.ok(errors.some((error) => error.includes('exact repo-relative')));
  assert.ok(errors.some((error) => error.includes('generator is required')));
  assert.ok(errors.some((error) => error.includes('lowercase')));
  const missing = await checkLineCounts({ root, config: config({ generatedExemptions: [{ ...entry, path: 'scripts/missing.mjs' }] }), today: TODAY });
  assert.ok(missing.violations.some((v) => v.kind === 'generated-integrity'));
  assert.ok(missing.violations.some((v) => v.kind === 'generated-stale'));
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

test('vendor provenance: broad, incomplete, unpinned and overlapping entries fail', () => {
  const errors = validateConfig(
    config({
      vendorExemptions: [
        // Whole vendor directory: blanket exemption, rejected.
        { path: 'apps/web/src/vendor', upstream: 'x', version: '1.0.0', source: 's' },
        { path: 'apps/web/src/vendor/a', upstream: '', version: 'latest', source: '' },
        { path: 'apps/web/src/vendor/b', upstream: 'b', version: '^2.0.0', source: 's' },
        { path: 'apps/web/src/vendor/b/sub', upstream: 'b', version: '2.0.0', source: 's' },
        { path: 'apps/web/src/vendor/c', upstream: 'c', version: '3.0.0', source: 's', sha256: 'bad' },
      ],
    }),
    TODAY,
  );
  assert.ok(errors.some((e) => e.includes('vendor/<library>')));
  assert.ok(errors.some((e) => e.includes('upstream is required')));
  assert.ok(errors.some((e) => e.includes('source is required')));
  assert.equal(errors.filter((e) => e.includes('version must be pinned')).length, 2);
  assert.ok(errors.some((e) => e.includes('overlaps vendor exemption')));
  assert.ok(errors.some((e) => e.includes('sha256 is required')));
  assert.ok(errors.some((e) => e.includes('sha256 must be a lowercase')));
});

test('vendor digest passes only for the registered immutable tree', async () => {
  const root = await fixture({ 'apps/web/src/vendor/lib/index.js': lines(900) });
  const entry = {
    path: 'apps/web/src/vendor/lib', upstream: 'lib', version: '1.2.3',
    source: 'https://example.invalid/lib', sha256: await vendorTreeDigest(root, 'apps/web/src/vendor/lib'),
  };
  const valid = await checkLineCounts({ root, config: config({ vendorExemptions: [entry] }), today: TODAY });
  assert.deepEqual(valid.violations, []);
  await writeFile(path.join(root, 'apps/web/src/vendor/lib/index.js'), lines(901));
  const changed = await checkLineCounts({ root, config: config({ vendorExemptions: [entry] }), today: TODAY });
  assert.ok(changed.violations.some((v) => v.kind === 'vendor-integrity'));
  assert.ok(changed.violations.some((v) => v.kind === 'over-ceiling'));
});

test('vendor tree digest uses locale-invariant code-unit path ordering', async () => {
  const root = await fixture({
    'apps/web/src/vendor/lib/z.js': 'z\n',
    'apps/web/src/vendor/lib/ä.js': 'umlaut\n',
    'apps/web/src/vendor/lib/A.js': 'upper\n',
  });
  const first = await vendorTreeDigest(root, 'apps/web/src/vendor/lib');
  const localeCompare = String.prototype.localeCompare;
  String.prototype.localeCompare = () => { throw new Error('locale ordering must not be used'); };
  try {
    assert.equal(await vendorTreeDigest(root, 'apps/web/src/vendor/lib'), first);
  } finally {
    String.prototype.localeCompare = localeCompare;
  }
});

test('a registered vendor exemption matching no file is stale', async () => {
  const result = await run(
    { 'scripts/tool.mjs': lines(10) },
    config({
      vendorExemptions: [
        {
          path: 'apps/web/src/vendor/gone',
          upstream: 'gone',
          version: '1.0.0',
          source: 'https://example.invalid/gone',
        },
      ],
    }),
  );
  assert.ok(result.violations.some((v) => v.kind === 'vendor-stale'));
  assert.ok(result.violations.some((v) => v.kind === 'config'));
});

test('exception expiry is capped at 30 days and the next milestone', () => {
  const base = {
    path: 'packages/shared/src/envelope.ts',
    maxLines: 450,
    reason: 'r',
    owner: 'o',
    followUp: 'f',
    created: '2026-12-14',
    expires: '2027-01-13',
    milestone: 'M7',
    milestoneDate: '2027-01-13',
  };
  assert.deepEqual(validateConfig(config({ exceptions: [base] }), TODAY), []);
  const tooLong = validateConfig(
    config({ exceptions: [{ ...base, expires: '2027-01-14', milestoneDate: '2027-02-01' }] }),
    TODAY,
  );
  assert.ok(tooLong.some((e) => e.includes('more than 30 days')));
  const pastMilestone = validateConfig(
    config({ exceptions: [{ ...base, expires: '2027-01-10', milestoneDate: '2027-01-05' }] }),
    TODAY,
  );
  assert.ok(pastMilestone.some((e) => e.includes('after next milestone')));
  const futureCreated = validateConfig(
    config({ exceptions: [{ ...base, created: '2026-12-20', expires: '2027-01-13' }] }),
    TODAY,
  );
  assert.ok(futureCreated.some((e) => e.includes('in the future')));
  const noMilestone = { ...base };
  delete noMilestone.milestoneDate;
  assert.ok(
    validateConfig(config({ exceptions: [noMilestone] }), TODAY).some((e) =>
      e.includes('milestoneDate must be YYYY-MM-DD'),
    ),
  );
});

test('git view: ignored untracked files are skipped, force-added ones count', async () => {
  const root = await fixture({
    '.gitignore': 'ignored/\n',
    'apps/api/src/ignored/big.service.ts': lines(900),
    'apps/api/src/new.service.ts': lines(351),
  });
  execFileSync('git', ['-C', root, 'init', '-q']);
  const before = await checkLineCounts({ root, config: config(), today: TODAY });
  assert.equal(before.violations.length, 1);
  assert.match(before.violations[0].path, /new\.service/);
  execFileSync('git', ['-C', root, 'add', '-f', 'apps/api/src/ignored/big.service.ts']);
  const after = await checkLineCounts({ root, config: config(), today: TODAY });
  assert.equal(after.violations.length, 2);
  assert.ok(after.violations.some((v) => /ignored\/big/.test(v.path)));
});

test('git view: a tracked file deleted in the worktree fails, not vanishes', async () => {
  const root = await fixture({ 'scripts/tool.mjs': lines(10) });
  execFileSync('git', ['-C', root, 'init', '-q']);
  execFileSync('git', ['-C', root, 'add', 'scripts/tool.mjs']);
  await rm(path.join(root, 'scripts/tool.mjs'));
  const result = await checkLineCounts({ root, config: config(), today: TODAY });
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].kind, 'missing-file');
});

test('a symlinked source file is counted through the link where supported', async (t) => {
  const root = await fixture({ 'apps/api/src/real.txt': lines(400) });
  try {
    await symlink('real.txt', path.join(root, 'apps/api/src/link.service.ts'));
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOTSUP') {
      t.skip(`symlinks unsupported on this host (${error.code})`);
      return;
    }
    throw error;
  }
  const result = await checkLineCounts({ root, config: config(), today: TODAY });
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0].path, /link\.service/);
});
