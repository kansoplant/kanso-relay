import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  assertComposeShape, assertSafeCommand, composeArgs, deploy, migrationGate,
  normalizeMigrationTimestamp, parseArgs, parseWebPort, repoMigrations,
  resolveBackupDir, DeployError,
} from './deploy-trial.mjs';

const HEAD = 'f08345f' + 'a'.repeat(33);
const MIGRATIONS = ['20261207210000-Init.ts', '20261217140000-ProfilePreferences.ts'];

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-trial-'));
  writeFileSync(join(root, '.env.trial'), 'MASTER_KEY=not-a-real-secret\nWEB_HOST_PORT=18700\n');
  writeFileSync(join(root, 'docker-compose.trial.yml'), [
    'name: kanso-relay-trial', 'services:', '  postgres:', '    networks: [relay_trial_net]',
    '  api:', '    networks: [relay_trial_net]', '  web:', '    ports:',
    '      - "127.0.0.1:${WEB_HOST_PORT:-18700}:80"', 'networks:', '  relay_trial_net:',
    '    name: kanso-relay-trial-net', ''].join('\n'));
  const migDir = join(root, 'apps/api/src/database/migrations');
  mkdirSync(migDir, { recursive: true });
  for (const name of MIGRATIONS) writeFileSync(join(migDir, name), '// fixture\n');
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));
  return root;
}

function fakeDeps(root, { applied = ['20261207210000', '20261217140000'], dirty = false, healthOk = true } = {}) {
  const calls = [];
  const run = async (argv, options = {}) => {
    assertSafeCommand(argv); // every planned command must pass the guard
    calls.push(argv.join(' '));
    const cmd = argv.join(' ');
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    if (cmd.startsWith('git rev-parse')) return ok(`${HEAD}\n`);
    if (cmd.startsWith('git status')) return ok(dirty ? ' M file.ts\n' : '');
    if (cmd.includes('config --services')) return ok('postgres\napi\nweb\n');
    if (cmd.includes('config --volumes')) return ok('relay_trial_pgdata\nrelay_trial_assetdata\n');
    if (cmd.includes('ps --services')) return ok('postgres\napi\nweb\n');
    if (cmd.includes('to_regclass')) return ok('t\n');
    if (cmd.includes('SELECT name FROM migrations')) return ok(`${applied.map((ts) => `Migration${ts}`).join('\n')}\n`);
    if (cmd.includes('pg_dump')) {
      writeFileSync(options.stdoutFile, 'fake-dump-bytes');
      return ok();
    }
    if (cmd.includes('ps -q')) return ok('id-api\nid-web\nid-pg\n');
    if (cmd.startsWith('docker inspect')) {
      return ok('api sha256:aaa\nweb sha256:bbb\npostgres sha256:ccc\n');
    }
    return ok();
  };
  return {
    calls,
    deps: {
      run,
      backupDir: `${root}-backups`,
      now: () => new Date('2026-12-17T12:00:00Z'),
      sleep: async () => {},
      healthTimeoutMs: 10,
      log: () => {},
      fetchHealth: async () => (healthOk
        ? { ok: true, status: 200, body: { status: 'ok', database: 'ok' } }
        : { ok: false, status: 502, body: {} }),
    },
  };
}

const mutating = (calls) => calls.filter((c) => / (up|build|exec .*pg_dump) /.test(` ${c} `));

test('parseArgs requires an approved SHA for a real deploy', () => {
  assert.throws(() => parseArgs([]), DeployError);
  assert.throws(() => parseArgs(['--sha', 'xyz']), DeployError);
  assert.throws(() => parseArgs(['--force']), DeployError);
  assert.deepEqual(parseArgs(['--dry-run']), { sha: null, dryRun: true, allowMigrations: false, help: false });
  assert.equal(parseArgs(['--sha', HEAD.toUpperCase()]).sha, HEAD);
});

test('command guard pins docker to the trial project and bans destructive ops', () => {
  assert.doesNotThrow(() => assertSafeCommand(['docker', ...composeArgs('up', '-d', 'api', 'web')]));
  for (const bad of [
    ['docker', 'compose', 'up', '-d'], // unscoped: could hit Finance
    ['docker', ...composeArgs('down', '-v')],
    ['docker', ...composeArgs('down')],
    ['docker', 'system', 'prune', '-a'],
    ['docker', 'volume', 'rm', 'kanso-relay-trial-pgdata'],
    ['rm', '-rf', '/'],
    ['git', 'push', 'origin', 'main'],
    ['docker', 'inspect', 'finance-db'],
  ]) assert.throws(() => assertSafeCommand(bad), DeployError, bad.join(' '));
});

test('parseWebPort reads only the port, migration gate splits pending/unknown', () => {
  assert.equal(parseWebPort('MASTER_KEY=x\nWEB_HOST_PORT="19000"\n'), 19000);
  assert.equal(parseWebPort('MASTER_KEY=x\n'), 18700);
  assert.deepEqual(repoMigrations([...MIGRATIONS, 'README.md']),
    ['20261207210000', '20261217140000']);
  assert.deepEqual(migrationGate(['1', '2'], ['1', '3']),
    { pending: ['2'], unknownApplied: ['3'] });
});

test('dry-run is read-only and reports pending migrations', async (t) => {
  const root = fixture(t);
  const { calls, deps } = fakeDeps(root, { applied: ['20261207210000'] });
  const record = await deploy(parseArgs(['--dry-run', '--sha', HEAD]), deps);
  assert.equal(record.result, 'dry-run-ok');
  assert.deepEqual(record.pendingMigrations, ['20261217140000']);
  assert.deepEqual(mutating(calls), []);
  assert.equal(existsSync(`${root}-backups`), false);
});

test('pending migrations stop the deploy before build, after backup', async (t) => {
  const root = fixture(t);
  const { calls, deps } = fakeDeps(root, { applied: ['20261207210000'] });
  await assert.rejects(deploy(parseArgs(['--sha', HEAD]), deps), /migration gate/);
  assert.ok(calls.some((c) => c.includes('pg_dump')), 'backup taken first');
  assert.ok(!calls.some((c) => c.includes(' build ')), 'no build');
  assert.ok(!calls.some((c) => c.includes('up -d api')), 'api/web not restarted');
  const log = readFileSync(join(`${root}-backups`, 'deploy-log.jsonl'), 'utf8');
  assert.match(log, /"result":"failed"/);
  assert.ok(!log.includes('not-a-real-secret'), 'log carries no secret');
});

test('--allow-migrations deploys, traces SHA/images/backup, releases lock', async (t) => {
  const root = fixture(t);
  const { calls, deps } = fakeDeps(root, { applied: ['20261207210000'] });
  const record = await deploy(parseArgs(['--sha', HEAD, '--allow-migrations']), deps);
  assert.equal(record.result, 'deployed');
  assert.equal(record.headSha, HEAD);
  assert.deepEqual(record.images, { api: 'sha256:aaa', web: 'sha256:bbb', postgres: 'sha256:ccc' });
  assert.ok(record.backup.bytes > 0 && record.backup.sha256.length === 64);
  assert.ok(calls.some((c) => c.includes('build api web')));
  assert.ok(calls.some((c) => c.includes('up -d --no-recreate postgres')), 'postgres never recreated pre-backup');
  assert.ok(!calls.some((c) => /down|prune|volume rm/.test(c)));
  assert.equal(existsSync(join(`${root}-backups`, '.deploy.lock')), false);
});

test('SHA mismatch and dirty tree stop before any docker mutation', async (t) => {
  const root = fixture(t);
  const a = fakeDeps(root);
  await assert.rejects(deploy(parseArgs(['--sha', '1'.repeat(40)]), a.deps), /does not match approved/);
  assert.deepEqual(mutating(a.calls), []);
  const b = fakeDeps(root, { dirty: true });
  await assert.rejects(deploy(parseArgs(['--sha', HEAD]), b.deps), /dirty/);
  assert.deepEqual(mutating(b.calls), []);
});

test('database ahead of checkout is refused even with --allow-migrations', async (t) => {
  const root = fixture(t);
  const { calls, deps } = fakeDeps(root, { applied: ['20261207210000', '20261217140000', '20261220000000'] });
  await assert.rejects(
    deploy(parseArgs(['--sha', HEAD, '--allow-migrations']), deps), /refusing to downgrade/);
  assert.ok(!calls.some((c) => c.includes(' build ')));
});

test('health failure reports forward-fix, never rolls back automatically', async (t) => {
  const root = fixture(t);
  const { calls, deps } = fakeDeps(root, { healthOk: false });
  await assert.rejects(deploy(parseArgs(['--sha', HEAD]), deps), /No automatic rollback/);
  assert.ok(!calls.some((c) => /down|prune|pg_restore|migration:revert/.test(c)));
});

test('a live deploy lock refuses a concurrent deploy', async (t) => {
  const root = fixture(t);
  const { deps } = fakeDeps(root);
  mkdirSync(deps.backupDir, { recursive: true });
  writeFileSync(join(deps.backupDir, '.deploy.lock'),
    JSON.stringify({ pid: process.pid, startedAt: '2026-12-17T11:00:00Z' }));
  await assert.rejects(deploy(parseArgs(['--sha', HEAD]), deps), /another deploy is running/);
});

test('health 200 with database not ok does not pass', async (t) => {
  const root = fixture(t);
  const { deps } = fakeDeps(root);
  deps.fetchHealth = async () => ({ ok: true, status: 200, body: { status: 'ok', database: 'error' } });
  await assert.rejects(deploy(parseArgs(['--sha', HEAD]), deps), /database=error/);
});

test('full 40-char SHA required; short SHA refused', () => {
  assert.throws(() => parseArgs(['--sha', 'f08345f']), /full 40-char/);
  assert.throws(() => parseArgs(['--sha', 'f'.repeat(41)]), DeployError);
});

test('migration timestamps normalize TypeORM renderings', () => {
  assert.equal(normalizeMigrationTimestamp('ProfilePreferences20261217140000'), '20261217140000');
  assert.equal(normalizeMigrationTimestamp(' 20261217140000.0 '), '20261217140000');
  assert.equal(normalizeMigrationTimestamp('nope'), null);
});

test('backup dir defaults outside repo and refuses in-repo override', () => {
  const dir = resolveBackupDir({}, '/repo/checkout', '/home/op');
  assert.equal(dir, '/home/op/.kanso-relay/trial-deploy');
  assert.throws(() => resolveBackupDir(
    { KANSO_RELAY_BACKUP_DIR: '/repo/checkout/backups' }, '/repo/checkout', '/home/op'), /inside the repo/);
});

test('compose shape pins network and loopback-only web port', () => {
  const good = ['services:', '  postgres:', '  api:', '  web:', '    ports:',
    '      - "127.0.0.1:18700:80"', 'networks:', '  relay_trial_net:',
    '    name: kanso-relay-trial-net'].join('\n');
  assert.doesNotThrow(() => assertComposeShape(good, 18700));
  assert.throws(() => assertComposeShape(good.replace('127.0.0.1', '0.0.0.0'), 18700), /loopback|exactly/);
  assert.throws(() => assertComposeShape(
    good.replace('  api:', '  api:\n    ports:\n      - "3000:3000"'), 18700), /publishes a host port/);
  assert.throws(() => assertComposeShape(good.replace('kanso-relay-trial-net', 'other-net'), 18700), /network/);
});

test('dry-run surfaces docker ps failure instead of reporting none running', async (t) => {
  const root = fixture(t);
  const { deps } = fakeDeps(root);
  const orig = deps.run;
  deps.run = async (argv, options) => (argv.join(' ').includes('ps --services')
    ? { code: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }
    : orig(argv, options));
  await assert.rejects(deploy(parseArgs(['--dry-run', '--sha', HEAD]), deps), /docker compose ps/);
});
