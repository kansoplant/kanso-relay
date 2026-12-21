import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import test from 'node:test';
import {
  assertCanonicalCompose, assertComposeShape, assertSafeCommand, buildChildEnv,
  composeArgs, deploy, isMainModule, migrationGate, normalizeMigrationTimestamp,
  parseArgs, parseWebPort, parseWebPortInfo, repoMigrations, resolveBackupDir,
  DeployError,
} from './deploy-trial.mjs';

const HEAD = 'f08345f' + 'a'.repeat(33);
const MIGRATIONS = ['20261207210000-Init.ts', '20261217140000-ProfilePreferences.ts'];

// Full trial shape: the static validator is an allowlist, so the fixture
// must carry the pinned volumes/network/env_file the real file has.
function goodCompose() {
  return [
    'name: kanso-relay-trial', 'services:',
    '  postgres:', '    image: postgres:16', '    restart: unless-stopped',
    '    volumes:', '      - relay_trial_pgdata:/var/lib/postgresql/data',
    '    networks:', '      - relay_trial_net',
    '  api:', '    build:', '      context: .', '      dockerfile: apps/api/Dockerfile',
    '    restart: unless-stopped', '    env_file:', '      - .env.trial',
    '    depends_on:', '      postgres:', '        condition: service_healthy',
    '    volumes:', '      - relay_trial_assetdata:/data/assets',
    '    networks:', '      - relay_trial_net',
    '  web:', '    build:', '      context: .', '      dockerfile: apps/web/Dockerfile',
    '    restart: unless-stopped', '    depends_on:', '      - api',
    '    networks:', '      - relay_trial_net',
    '    ports:', '      - "127.0.0.1:${WEB_HOST_PORT:-18700}:80"',
    'volumes:', '  relay_trial_pgdata:', '    name: kanso-relay-trial-pgdata',
    '  relay_trial_assetdata:', '    name: kanso-relay-trial-assetdata',
    'networks:', '  relay_trial_net:', '    name: kanso-relay-trial-net', '',
  ].join('\n');
}

function canonicalCompose() {
  return {
    name: 'kanso-relay-trial',
    services: {
      postgres: {
        networks: { relay_trial_net: null },
        volumes: [{ type: 'volume', source: 'relay_trial_pgdata', target: '/var/lib/postgresql/data' }],
      },
      api: {
        networks: { relay_trial_net: null },
        volumes: [{ type: 'volume', source: 'relay_trial_assetdata', target: '/data/assets' }],
      },
      web: {
        networks: { relay_trial_net: null },
        ports: [{
          host_ip: '127.0.0.1', published: '${WEB_HOST_PORT:-18700}',
          target: 80, protocol: 'tcp', mode: 'host',
        }],
      },
    },
    volumes: {
      relay_trial_pgdata: { name: 'kanso-relay-trial-pgdata' },
      relay_trial_assetdata: { name: 'kanso-relay-trial-assetdata' },
    },
    networks: { relay_trial_net: { name: 'kanso-relay-trial-net' } },
  };
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'deploy-trial-'));
  writeFileSync(join(root, '.env.trial'), 'MASTER_KEY=not-a-real-secret\nWEB_HOST_PORT=18700\n');
  writeFileSync(join(root, 'docker-compose.trial.yml'), goodCompose());
  const migDir = join(root, 'apps', 'api', 'src', 'database', 'migrations');
  mkdirSync(migDir, { recursive: true });
  for (const name of MIGRATIONS) writeFileSync(join(migDir, name), '// fixture\n');
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));
  return root;
}

function fakeDeps(root, {
  applied = ['20261207210000', '20261217140000'], dirty = false,
  healthOk = true, composeConfig = canonicalCompose(), composeConfigCode = 0,
} = {}) {
  const calls = [];
  const run = async (argv, options = {}) => {
    assertSafeCommand(argv); // every planned command must pass the guard
    calls.push(argv.join(' '));
    const cmd = argv.join(' ');
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    if (cmd.startsWith('git rev-parse')) return ok(`${HEAD}\n`);
    if (cmd.startsWith('git status')) return ok(dirty ? ' M file.ts\n' : '');
    if (cmd.includes('config --no-interpolate')) {
      return composeConfigCode === 0
        ? ok(JSON.stringify(composeConfig))
        : { code: composeConfigCode, stdout: '', stderr: 'MASTER_KEY=not-a-real-secret' };
    }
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
    if (cmd.includes('inspect --format')) {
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

test('command guard pins docker to default context + trial project, bans destructive ops', () => {
  assert.doesNotThrow(() => assertSafeCommand(['docker', ...composeArgs('up', '-d', 'api', 'web')]));
  for (const bad of [
    ['docker', 'compose', 'up', '-d'], // unscoped: could hit Finance
    ['docker', '--context', 'evil', 'compose', '-p', 'kanso-relay-trial',
      '--env-file', '.env.trial', '-f', 'docker-compose.trial.yml', 'up', '-d'],
    ['docker', ...composeArgs('down', '-v')],
    ['docker', ...composeArgs('down')],
    ['docker', 'system', 'prune', '-a'],
    ['docker', 'volume', 'rm', 'kanso-relay-trial-pgdata'],
    ['rm', '-rf', '/'],
    ['git', 'push', 'origin', 'main'],
    ['docker', 'inspect', 'finance-db'],
    ['docker', '--context', 'default', 'inspect', 'finance-db'],
  ]) assert.throws(() => assertSafeCommand(bad), DeployError, bad.join(' '));
});

test('child env strips steering vars case-insensitively (Windows env)', () => {
  const child = buildChildEnv({
    Path: 'C:\\Windows', WEB_HOST_PORT: '9999', Web_Host_Port: '8888',
    docker_host: 'tcp://evil:2375', DOCKER_CONTEXT: 'evil',
    COMPOSE_PROFILES: 'x', Compose_File: 'evil.yml', GIT_DIR: 'C:\\evil\\.git',
    KEEP_ME: '1',
  });
  assert.deepEqual(child, { Path: 'C:\\Windows', KEEP_ME: '1' });
});

test('parseWebPort reads only the port, migration gate splits pending/unknown', () => {
  assert.equal(parseWebPort('MASTER_KEY=x\nWEB_HOST_PORT="19000"\n'), 19000);
  assert.equal(parseWebPort('MASTER_KEY=x\n'), 18700);
  assert.deepEqual(repoMigrations([...MIGRATIONS, 'README.md']),
    ['20261207210000', '20261217140000']);
  assert.deepEqual(migrationGate(['1', '2'], ['1', '3']),
    { pending: ['2'], unknownApplied: ['3'] });
});

test('parseWebPort refuses duplicate/malformed/out-of-range ports', () => {
  // Duplicate: Compose and a first-match parser would bind different ports.
  assert.throws(() => parseWebPort('WEB_HOST_PORT=18700\nWEB_HOST_PORT=9999\n'), /duplicate/);
  assert.throws(() => parseWebPort('WEB_HOST_PORT=abc\n'), /malformed/);
  assert.throws(() => parseWebPort('WEB_HOST_PORT=18700x\n'), /malformed/);
  assert.throws(() => parseWebPort('WEB_HOST_PORT=018700\n'), /malformed/);
  assert.throws(() => parseWebPort('WEB_HOST_PORT=80\n'), /outside/);
  assert.throws(() => parseWebPort('WEB_HOST_PORT=99999\n'), /outside/);
  assert.deepEqual(parseWebPortInfo('WEB_HOST_PORT=\n'), { port: 18700, fromEnvFile: false });
  assert.deepEqual(parseWebPortInfo('export WEB_HOST_PORT=19000 # trial\r\n'),
    { port: 19000, fromEnvFile: true });
  assert.equal(parseWebPort('\uFEFFWEB_HOST_PORT=19001\r\n'), 19001);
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
  assert.ok(calls.every((c) => !c.startsWith('docker ') || c.startsWith('docker --context default ')),
    'every docker call pinned to the local default context');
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

test('migration timestamps ignore digits before the 14-digit timestamp', () => {
  // Slice numbers sit directly before the timestamp in these class names;
  // including them faked pending migrations and blocked trial deploys.
  assert.equal(normalizeMigrationTimestamp('IdentityM9Slice120261218180000'), '20261218180000');
  assert.equal(normalizeMigrationTimestamp('IdentityM9Slice220261219120000'), '20261219120000');
  assert.equal(normalizeMigrationTimestamp('IdentityM9Slice320261219180000'), '20261219180000');
  assert.equal(normalizeMigrationTimestamp('IdentityM9Slice120261218180000.0'), '20261218180000');
});

test('backup dir defaults outside repo and refuses in-repo override', () => {
  const home = join(path.parse(process.cwd()).root, 'home', 'op');
  const repo = join(path.parse(process.cwd()).root, 'repo', 'checkout');
  assert.equal(resolveBackupDir({}, repo, home),
    join(home, '.kanso-relay', 'trial-deploy'));
  assert.throws(() => resolveBackupDir(
    { KANSO_RELAY_BACKUP_DIR: join(repo, 'backups') }, repo, home), /inside the repo/);
});

test('backup dir Windows path semantics: case, drive, UNC, sibling prefix', () => {
  const win = path.win32;
  assert.equal(
    resolveBackupDir({}, 'C:\\repo\\kanso-relay', 'C:\\Users\\op', win),
    'C:\\Users\\op\\.kanso-relay\\trial-deploy');
  // Case-insensitive in-repo override must not slip past on Windows.
  assert.throws(() => resolveBackupDir(
    { KANSO_RELAY_BACKUP_DIR: 'c:\\REPO\\kanso-relay\\backups' },
    'C:\\repo\\kanso-relay', 'C:\\Users\\op', win), /inside the repo/);
  // Sibling sharing a name prefix is outside; another drive is outside.
  assert.equal(resolveBackupDir(
    { KANSO_RELAY_BACKUP_DIR: 'C:\\repo\\kanso-relay-2\\backups' },
    'C:\\repo\\kanso-relay', 'C:\\Users\\op', win), 'C:\\repo\\kanso-relay-2\\backups');
  assert.equal(resolveBackupDir(
    { KANSO_RELAY_BACKUP_DIR: 'D:\\backups' },
    'C:\\repo\\kanso-relay', 'C:\\Users\\op', win), 'D:\\backups');
  assert.throws(() => resolveBackupDir(
    { KANSO_RELAY_BACKUP_DIR: '\\\\server\\share\\repo\\backups' },
    '\\\\server\\share\\repo', 'C:\\Users\\op', win), /inside the repo/);
  assert.equal(resolveBackupDir(
    { KANSO_RELAY_BACKUP_DIR: '\\\\server\\share\\backups' },
    '\\\\server\\share\\repo', 'C:\\Users\\op', win), '\\\\server\\share\\backups');
});

test('entry-point detection holds for Windows paths with spaces', () => {
  assert.equal(isMainModule(
    'C:\\Users\\A B\\kanso-relay\\scripts\\deploy-trial.mjs',
    'file:///C:/Users/A%20B/kanso-relay/scripts/deploy-trial.mjs', 'win32'), true);
  assert.equal(isMainModule(
    'C:\\Users\\A B\\kanso-relay\\scripts\\other.mjs',
    'file:///C:/Users/A%20B/kanso-relay/scripts/deploy-trial.mjs', 'win32'), false);
  assert.equal(isMainModule('/repo/scripts/deploy-trial.mjs',
    'file:///repo/scripts/deploy-trial.mjs', 'linux'), true);
  assert.equal(isMainModule(undefined, 'file:///repo/x.mjs', 'linux'), false);
});

test('compose shape pins network and loopback-only web port', () => {
  const good = goodCompose();
  assert.doesNotThrow(() => assertComposeShape(good, 18700, { fromEnvFile: true }));
  assert.doesNotThrow(() => assertComposeShape(good, 18700));
  // Env-file port override: placeholder default is irrelevant once set.
  assert.doesNotThrow(() => assertComposeShape(good, 19000, { fromEnvFile: true }));
  assert.throws(() => assertComposeShape(good, 19000), /does not resolve/);
  assert.throws(() => assertComposeShape(good.replace('127.0.0.1', '0.0.0.0'), 18700), /exactly/);
  assert.throws(() => assertComposeShape(
    good.replace('  api:', '  api:\n    ports:\n      - "3000:3000"'), 18700), /exactly one ports|unexpected key/);
  assert.throws(() => assertComposeShape(good.replace('kanso-relay-trial-net', 'other-net'), 18700), /network/);
  // Windows checkout: CRLF + BOM must not change the verdict.
  assert.doesNotThrow(() => assertComposeShape(
    `\uFEFF${good.replaceAll('\n', '\r\n')}`, 18700, { fromEnvFile: true }));
});

test('compose shape rejects adversarial port mappings', () => {
  const good = goodCompose();
  const webPort = '      - "127.0.0.1:${WEB_HOST_PORT:-18700}:80"';
  const cases = {
    'extra web port, non-80 container port': good.replace(webPort,
      `${webPort}\n      - "0.0.0.0:9999:3000"`),
    'extra web port, random host port': good.replace(webPort, `${webPort}\n      - "8080"`),
    'extra web port, IPv6 wildcard': good.replace(webPort, `${webPort}\n      - "[::]:9999:3000"`),
    'container port 8080 substring trick': good.replace(':80"', ':8080"'),
    'port range': good.replace(webPort, '      - "127.0.0.1:18700-18705:80-85"'),
    'udp protocol': good.replace(':80"', ':80/udp"'),
    'host port mismatch': good.replace(webPort, '      - "127.0.0.1:9999:80"'),
    'api flow-style ports': good.replace('  api:', '  api:\n    ports: ["0.0.0.0:3000:3000"]'),
    'api ports, 3-space indent': good.replace('  api:', '  api:\n   ports:\n    - "0.0.0.0:3000:3000"'),
    'api quoted ports key': good.replace('  api:', '  api:\n    "ports":\n      - "0.0.0.0:3000:3000"'),
    'postgres long-syntax ports': good.replace('  postgres:',
      '  postgres:\n    ports:\n      - target: 5432\n        published: 5432\n        host_ip: 0.0.0.0'),
    'web long-syntax ports': good.replace(`    ports:\n${webPort}`,
      '    ports:\n      - target: 80\n        published: 18700\n        host_ip: 127.0.0.1'),
    'duplicate web ports block': good.replace(webPort,
      `${webPort}\n    ports:\n      - "0.0.0.0:9999:3000"`),
    'flow-style web service': good.replace('  web:', '  web: {ports: ["0.0.0.0:9999:80"]}'),
    'anchor + merge key hiding ports': `x-ports: &p\n  ports: ["0.0.0.0:3000:3000"]\n${
      good.replace('  api:', '  api:\n    <<: *p')}`,
    'extends hiding ports': good.replace('  api:', '  api:\n    extends:\n      service: web'),
    'expose on api': good.replace('  api:', '  api:\n    expose:\n      - "3000"'),
  };
  for (const [name, text] of Object.entries(cases)) {
    assert.throws(() => assertComposeShape(text, 18700, { fromEnvFile: true }),
      DeployError, name);
  }
});

test('compose shape rejects isolation escapes beyond ports', () => {
  const good = goodCompose();
  const cases = {
    'network_mode host': good.replace('  web:', '  web:\n    network_mode: host'),
    'privileged': good.replace('  api:', '  api:\n    privileged: true'),
    'container_name collision': good.replace('  api:', '  api:\n    container_name: finance-db'),
    'profiles hiding a service': good.replace('  web:', '  web:\n    profiles: [x]'),
    'extra service network': good.replace(
      '  web:\n    build:', '  web:\n    build:').replace(
      '    networks:\n      - relay_trial_net\n    ports:',
      '    networks:\n      - relay_trial_net\n      - finance_net\n    ports:'),
    'external network': good.replace(
      '  relay_trial_net:\n    name: kanso-relay-trial-net',
      '  relay_trial_net:\n    name: kanso-relay-trial-net\n    external: true'),
    'decoy network name': good.replace(
      '  relay_trial_net:\n    name: kanso-relay-trial-net',
      '  relay_trial_net:\n    name: finance-net'),
    'foreign volume name': good.replace('kanso-relay-trial-pgdata', 'finance-pgdata'),
    'bind mount': good.replace(
      '- relay_trial_assetdata:/data/assets', '- /host/finance:/data/assets'),
    'long-syntax bind volume': good.replace(
      '      - relay_trial_assetdata:/data/assets',
      '      - type: bind\n        source: /host/finance\n        target: /data/assets'),
    'foreign env_file': good.replace('- .env.trial', '- ../finance/.env'),
    'top-level include': `include:\n  - evil.yml\n${good}`,
    'unknown service key': good.replace('  api:', '  api:\n    devices:\n      - /dev/fuse'),
    'duplicate service': `${good.replace('volumes:', '  web:\n    networks:\n      - relay_trial_net\nvolumes:')}`,
  };
  for (const [name, text] of Object.entries(cases)) {
    assert.throws(() => assertComposeShape(text, 18700, { fromEnvFile: true }),
      DeployError, name);
  }
});

test('canonical compose validation catches rendered port/isolation escapes', () => {
  const good = canonicalCompose();
  assert.doesNotThrow(() => assertCanonicalCompose(good, 18700, { fromEnvFile: true }));
  const literal = canonicalCompose();
  literal.services.web.ports[0].published = '18700';
  assert.doesNotThrow(() => assertCanonicalCompose(literal, 18700));
  const mutations = {
    'api publishes': (c) => { c.services.api.ports = [{ host_ip: '', published: '3000', target: 3000 }]; },
    'postgres publishes': (c) => { c.services.postgres.ports = [{ host_ip: '127.0.0.1', published: '5432', target: 5432 }]; },
    'web wildcard host_ip': (c) => { c.services.web.ports[0].host_ip = '0.0.0.0'; },
    'web empty host_ip': (c) => { c.services.web.ports[0].host_ip = ''; },
    'web extra port (range expansion)': (c) => {
      c.services.web.ports.push({ host_ip: '127.0.0.1', published: '18701', target: 81 });
    },
    'web udp': (c) => { c.services.web.ports[0].protocol = 'udp'; },
    'web ingress mode': (c) => { c.services.web.ports[0].mode = 'ingress'; },
    'web wrong published': (c) => { c.services.web.ports[0].published = '9999'; },
    'network_mode host': (c) => { c.services.web.network_mode = 'host'; },
    'privileged': (c) => { c.services.api.privileged = true; },
    'external network': (c) => { c.networks.relay_trial_net.external = true; },
    'extra service network': (c) => { c.services.web.networks.finance_net = null; },
    'bind volume': (c) => {
      c.services.api.volumes = [{ type: 'bind', source: '/host/finance', target: '/data/assets' }];
    },
    'volume driver_opts bind': (c) => {
      c.volumes.relay_trial_pgdata.driver_opts = { type: 'none', o: 'bind', device: '/host/finance' };
    },
    'expose on api': (c) => { c.services.api.expose = ['3000']; },
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    const config = canonicalCompose();
    mutate(config);
    assert.throws(() => assertCanonicalCompose(config, 18700, { fromEnvFile: true }),
      DeployError, name);
  }
});

test('canonical short-form web port (Compose v5.8.1) accepts only the safe loopback mapping', () => {
  const accepts = [
    ['literal', '127.0.0.1:18700:80', {}],
    ['literal /tcp', '127.0.0.1:18700:80/tcp', {}],
    // --no-interpolate keeps the placeholder in the rendered model.
    ['placeholder', '127.0.0.1:${WEB_HOST_PORT:-18700}:80', { fromEnvFile: true }],
  ];
  for (const [name, port, opts] of accepts) {
    const config = canonicalCompose();
    config.services.web.ports = [port];
    assert.doesNotThrow(() => assertCanonicalCompose(config, 18700, opts), name);
  }
  const rejects = {
    'wildcard host': '0.0.0.0:18700:80',
    'no host_ip': '18700:80',
    'wrong published': '127.0.0.1:9999:80',
    'wrong target': '127.0.0.1:18700:81',
    'udp': '127.0.0.1:18700:80/udp',
    'published range': '127.0.0.1:18700-18701:80',
    'target range': '127.0.0.1:18700:80-81',
    'placeholder wrong default': '127.0.0.1:${WEB_HOST_PORT:-9999}:80',
    'garbage': 'not-a-port',
  };
  for (const [name, port] of Object.entries(rejects)) {
    const config = canonicalCompose();
    config.services.web.ports = [port];
    assert.throws(() => assertCanonicalCompose(config, 18700), DeployError, name);
  }
  const extra = canonicalCompose();
  extra.services.web.ports = ['127.0.0.1:18700:80', '127.0.0.1:18701:81'];
  assert.throws(() => assertCanonicalCompose(extra, 18700), DeployError, 'extra mapping');
});

test('canonical escape stops deploy before mutation; render failure leaks no secret', async (t) => {
  const root = fixture(t);
  const evil = canonicalCompose();
  evil.services.api.ports = [{ host_ip: '', published: '3000', target: 3000 }];
  const a = fakeDeps(root, { composeConfig: evil });
  await assert.rejects(deploy(parseArgs(['--dry-run', '--sha', HEAD]), a.deps),
    /only web may/);
  assert.deepEqual(mutating(a.calls), []);
  const b = fakeDeps(root, { composeConfigCode: 1 });
  await assert.rejects(deploy(parseArgs(['--dry-run', '--sha', HEAD]), b.deps), (err) => {
    assert.match(err.message, /canonical compose config/);
    assert.ok(!err.message.includes('not-a-real-secret'), 'no env_file value in error');
    return true;
  });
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
