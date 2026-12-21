#!/usr/bin/env node
/** M8.6 one-command trial deploy: lock, backup outside repo, migration gate,
 * trial-scoped compose only (Finance never addressed), no automatic DB
 * rollback, no secrets printed/logged. Owner approves the SHA. */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync,
  readdirSync, statSync, unlinkSync, writeFileSync, createWriteStream } from 'node:fs';
import { homedir } from 'node:os';
import path, { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertCanonicalCompose, assertComposeShape, DeployError, NETWORK,
  parseWebPort, parseWebPortInfo, PROJECT, SERVICES, VOLUMES } from './deploy-trial-compose.mjs';

export { assertCanonicalCompose, assertComposeShape, DeployError, NETWORK,
  parseWebPort, parseWebPortInfo, PROJECT, SERVICES, VOLUMES };
export const COMPOSE_FILE = 'docker-compose.trial.yml';
export const ENV_FILE = '.env.trial';
/** DB dumps live outside the repo (home ACL on Windows); override via
 * KANSO_RELAY_BACKUP_DIR. pathImpl injectable for Windows-path tests. */
export function resolveBackupDir(env = process.env, cwd = process.cwd(), home = homedir(), p = path) {
  const dir = p.resolve(env.KANSO_RELAY_BACKUP_DIR || p.join(home, '.kanso-relay', 'trial-deploy'));
  const rel = p.relative(p.resolve(cwd), dir);
  if (rel === '' || (!rel.startsWith(`..${p.sep}`) && rel !== '..' && !p.isAbsolute(rel))) {
    throw new DeployError(`backup dir ${dir} is inside the repo; set KANSO_RELAY_BACKUP_DIR outside the checkout`);
  }
  return dir;
}
const MIGRATIONS_DIR = join('apps', 'api', 'src', 'database', 'migrations');

export function parseArgs(argv) {
  const opts = { sha: null, dryRun: false, allowMigrations: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--allow-migrations') opts.allowMigrations = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--sha') {
      const value = argv[i + 1];
      if (!value || !/^[0-9a-f]{40}$/i.test(value)) {
        throw new DeployError('--sha needs the full 40-char git SHA the Owner approved (short SHAs are ambiguous)');
      }
      opts.sha = value.toLowerCase();
      i += 1;
    } else throw new DeployError(`unknown argument: ${arg} (see --help)`);
  }
  if (!opts.help && !opts.dryRun && !opts.sha) {
    throw new DeployError('refusing to deploy without --sha <owner-approved-sha>; use --dry-run for a read-only preflight');
  }
  return opts;
}

/** Every docker call pins the local default context + trial project/file/
 * env-file, so DOCKER_CONTEXT/COMPOSE_* state cannot redirect a deploy. */
export function composeArgs(...rest) {
  return ['--context', 'default', 'compose', '-p', PROJECT,
    '--env-file', ENV_FILE, '-f', COMPOSE_FILE, ...rest];
}

/** Child env minus steering vars (case-insensitive, for Windows):
 * WEB_HOST_PORT (validated .env.trial value must win), DOCKER_/COMPOSE_
 * (daemon/stack redirection), GIT_* (checkout verification redirection). */
export function buildChildEnv(env = process.env) {
  const child = {};
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (upper === 'WEB_HOST_PORT' || upper.startsWith('DOCKER_')
      || upper.startsWith('COMPOSE_') || upper.startsWith('GIT_')) continue;
    child[key] = value;
  }
  return child;
}

const FORBIDDEN = [
  ['down'], ['prune'], ['volume', 'rm'], ['volume', 'remove'], ['rm'],
  ['system', 'prune'], ['container', 'prune'], ['image', 'prune'],
];

export function assertSafeCommand(argv) {
  const [bin, ...args] = argv;
  if (bin === 'git' && ['rev-parse', 'status'].includes(args[0])) return argv;
  if (bin !== 'docker') throw new DeployError(`refusing to run non-docker/git command: ${bin}`);
  if (args[0] === '--context' && args[1] === 'default'
    && args[2] === 'inspect' && args[3] === '--format') return argv; // IDs from trial `compose ps -q`
  const prefix = composeArgs();
  const pinned = prefix.every((word, i) => args[i] === word);
  if (!pinned) throw new DeployError(`refusing unscoped docker command: docker ${args.join(' ')}`);
  const tail = args.slice(prefix.length);
  for (const bad of FORBIDDEN) {
    if (bad.every((word, i) => tail[i] === word)) {
      throw new DeployError(`refusing forbidden deploy command: docker ${args.join(' ')}`);
    }
  }
  // `config --volumes` only lists volumes; -v/--volumes deletes them on down/rm.
  if (['down', 'rm'].includes(tail[0]) && (tail.includes('-v') || tail.includes('--volumes'))) {
    throw new DeployError(`refusing volume-deleting deploy command: docker ${args.join(' ')}`);
  }
  return argv;
}

/** Migration timestamps shipped in this checkout, from the file names. */
export function repoMigrations(filenames) {
  return filenames
    .map((name) => name.match(/^(\d{14})-.+\.ts$/))
    .filter(Boolean)
    .map((match) => match[1])
    .sort();
}

export function migrationGate(repo, applied) {
  const appliedSet = new Set(applied);
  const repoSet = new Set(repo);
  return {
    pending: repo.filter((ts) => !appliedSet.has(ts)),
    unknownApplied: applied.filter((ts) => !repoSet.has(ts)),
  };
}

/** Normalize TypeORM migration ids (class name / bigint rendering) to
 * digit strings so format never fakes a pending-migration gate.
 * Migration timestamps are 14 digits (YYYYMMDDHHmmss); class names may
 * carry digits immediately before the timestamp (e.g. a slice number in
 * IdentityM9Slice120261218180000), so only the final 14 digits count. */
export function normalizeMigrationTimestamp(value) {
  const digits = String(value).trim().replace(/\.0+$/, '').match(/(\d+)$/)?.[1];
  if (!digits) return null;
  return digits.length > 14 ? digits.slice(-14) : digits.replace(/^0+(?=\d)/, '');
}

function defaultRun(argv, { stdoutFile = null } = {}) {
  assertSafeCommand(argv);
  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { shell: false, env: buildChildEnv() });
    let stdout = '';
    let stderr = '';
    const out = stdoutFile ? createWriteStream(stdoutFile) : null;
    if (out) child.stdout.pipe(out);
    else child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => resolve({ code: -1, stdout, stderr: String(err) }));
    child.on('close', (code) => { // backup must be flushed before size/hash checks
      if (!out) return resolve({ code: code ?? -1, stdout, stderr });
      out.end(() => resolve({ code: code ?? -1, stdout, stderr }));
    });
  });
}

async function mustRun(deps, argv, what, options) {
  const result = await deps.run(argv, options);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout || '').replace(/([A-Z][A-Z0-9_]{2,})=\S+/g, '$1=<redacted>').trim().split('\n').slice(-3).join('\n');
    throw new DeployError(`${what} failed (exit ${result.code})${detail ? `: ${detail}` : ''}`);
  }
  return result;
}

function acquireLock(deps) {
  mkdirSync(deps.backupDir, { recursive: true, mode: 0o700 });
  const lockPath = join(deps.backupDir, '.deploy.lock');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx');
      const token = randomUUID();
      writeFileSync(fd, JSON.stringify({ pid: process.pid, token, startedAt: deps.now().toISOString() }));
      closeSync(fd);
      return () => { try {
        if (JSON.parse(readFileSync(lockPath, 'utf8')).token === token) unlinkSync(lockPath);
      } catch { /* already gone */ } };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      let holder = null;
      try { holder = JSON.parse(readFileSync(lockPath, 'utf8')); } catch { /* unreadable = stale */ }
      const alive = holder?.pid && (() => { try { process.kill(holder.pid, 0); return true; } catch { return false; } })();
      if (alive) throw new DeployError(`another deploy is running (pid ${holder.pid}, since ${holder.startedAt}); refusing to run concurrently`);
      unlinkSync(lockPath); // stale lock from a crashed deploy
    }
  }
  throw new DeployError('could not acquire the deploy lock');
}

async function preflight(opts, deps, record) {
  if (!existsSync(ENV_FILE)) throw new DeployError(`${ENV_FILE} not found — run from the repo root on the trial host`);
  if (!existsSync(COMPOSE_FILE)) throw new DeployError(`${COMPOSE_FILE} not found — run from the repo root`);
  const portInfo = parseWebPortInfo(readFileSync(ENV_FILE, 'utf8'));
  record.webPort = portInfo.port;

  const head = (await mustRun(deps, ['git', 'rev-parse', 'HEAD'], 'git rev-parse')).stdout.trim().toLowerCase();
  record.headSha = head;
  if (opts.sha && head !== opts.sha) {
    throw new DeployError(`checkout HEAD ${head.slice(0, 12)} does not match approved --sha ${opts.sha}; check out the approved commit first`);
  }
  const dirty = (await mustRun(deps, ['git', 'status', '--porcelain'], 'git status')).stdout.trim();
  if (dirty && !opts.dryRun) throw new DeployError('working tree is dirty; deploy only a clean checkout of the approved SHA');
  record.dirtyTree = Boolean(dirty);

  assertComposeShape(readFileSync(COMPOSE_FILE, 'utf8'), record.webPort, portInfo);
  await mustRun(deps, ['docker', ...composeArgs('version')], 'docker compose version (is Docker running?)');
  await mustRun(deps, ['docker', ...composeArgs('config', '--quiet')], 'docker compose config validation');
  const services = (await mustRun(deps, ['docker', ...composeArgs('config', '--services')], 'list compose services'))
    .stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).sort();
  if (JSON.stringify(services) !== JSON.stringify(SERVICES)) {
    throw new DeployError(`unexpected compose services [${services.join(', ')}]; expected exactly [${SERVICES.join(', ')}] — refusing to touch a different stack`);
  }
  const volumes = (await mustRun(deps, ['docker', ...composeArgs('config', '--volumes')], 'list compose volumes'))
    .stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  // `config --volumes` lists logical names; accept those or the pinned real names.
  const logical = ['relay_trial_assetdata', 'relay_trial_pgdata'];
  if (!volumes.every((v) => logical.includes(v) || VOLUMES.includes(v)) || volumes.length !== 2) {
    throw new DeployError(`unexpected compose volumes [${volumes.join(', ')}] — refusing to touch a different stack`);
  }
  // Canonical model Compose renders: catches YAML tricks the static
  // allowlist might miss. --no-interpolate keeps ${...} placeholders;
  // raw output is parsed in memory, never printed/logged (env_file
  // values may ride along), and failures report no output detail.
  const rendered = await deps.run(['docker', ...composeArgs('config', '--no-interpolate', '--format', 'json')]);
  if (rendered.code !== 0) {
    throw new DeployError('could not render canonical compose config (config --no-interpolate --format json); refusing to deploy without port/isolation validation');
  }
  let canonical;
  try { canonical = JSON.parse(rendered.stdout); } catch {
    throw new DeployError('canonical compose config was not valid JSON; refusing to deploy without port/isolation validation');
  }
  assertCanonicalCompose(canonical, record.webPort, portInfo);
}

async function appliedMigrations(deps) {
  const sql = "SELECT name FROM migrations ORDER BY timestamp";
  const probe = await deps.run(['docker', ...composeArgs('exec', '-T', 'postgres',
    'psql', '-U', 'kanso_relay', '-d', 'kanso_relay_trial', '-tA', '-c',
    "SELECT to_regclass('public.migrations') IS NOT NULL")]);
  if (probe.code !== 0) throw new DeployError('could not query the trial database (is postgres healthy?)');
  if (probe.stdout.trim() !== 't') return []; // fresh database: everything is pending
  const result = await mustRun(deps, ['docker', ...composeArgs('exec', '-T', 'postgres',
    'psql', '-U', 'kanso_relay', '-d', 'kanso_relay_trial', '-tA', '-c', sql)], 'read applied migrations');
  return result.stdout.split(/\r?\n/).map(normalizeMigrationTimestamp).filter(Boolean);
}

async function waitHealthy(deps, record) {
  const url = `http://127.0.0.1:${record.webPort}/health`;
  const deadline = Date.now() + deps.healthTimeoutMs;
  let last = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await deps.fetchHealth(url);
      if (res.ok && res.body?.database === 'ok') { record.health = res.body; return; }
      last = `HTTP ${res.status} database=${res.body?.database ?? 'unknown'}`;
    } catch (err) { last = String(err.cause?.code ?? err.message ?? err); }
    await deps.sleep(3000);
  }
  throw new DeployError(`health check ${url} did not pass within ${deps.healthTimeoutMs / 1000}s (last: ${last}). `
    + 'No automatic rollback: check `docker compose -p kanso-relay-trial logs api web`, forward-fix, '
    + 'or redeploy the previous approved SHA. Restore the pg_dump backup only manually, with Owner approval.');
}

export async function deploy(opts, deps) {
  const record = {
    startedAt: deps.now().toISOString(), dryRun: opts.dryRun,
    approvedSha: opts.sha, allowMigrations: opts.allowMigrations, result: 'running',
  };
  const release = opts.dryRun ? null : acquireLock(deps);
  try {
    await preflight(opts, deps, record);
    const repo = repoMigrations(readdirSync(MIGRATIONS_DIR));
    record.repoMigrations = repo.length;

    if (opts.dryRun) {
      const ps = await mustRun(deps, ['docker', ...composeArgs('ps', '--services', '--filter', 'status=running')], 'list running trial services (docker compose ps)');
      record.runningServices = ps.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (record.runningServices.includes('postgres')) {
        const gate = migrationGate(repo, await appliedMigrations(deps));
        record.pendingMigrations = gate.pending;
        record.unknownAppliedMigrations = gate.unknownApplied;
      } else record.pendingMigrations = 'unknown (postgres not running)';
      record.result = 'dry-run-ok';
      deps.log(`dry-run OK: HEAD ${record.headSha.slice(0, 12)}${record.dirtyTree ? ' (dirty tree)' : ''}, `
        + `running [${record.runningServices.join(', ') || 'none'}], pending migrations: `
        + `${Array.isArray(record.pendingMigrations) ? record.pendingMigrations.join(', ') || 'none' : record.pendingMigrations}`);
      deps.log('a real deploy would: lock → start postgres if needed → pg_dump backup → migration gate '
        + `(${opts.allowMigrations ? 'allowed' : 'stops if pending'}) → build api+web → up api+web → health poll → log`);
      return record;
    }

    // Ensure the trial database is up so backup + gate read real state.
    // Only the trial project is addressed; api/web keep serving meanwhile.
    await mustRun(deps, ['docker', ...composeArgs('up', '-d', '--no-recreate', 'postgres')], 'start trial postgres');
    const readyDeadline = Date.now() + 60_000;
    for (;;) {
      const probe = await deps.run(['docker', ...composeArgs('exec', '-T', 'postgres',
        'pg_isready', '-U', 'kanso_relay', '-d', 'kanso_relay_trial')]);
      if (probe.code === 0) break;
      if (Date.now() > readyDeadline) throw new DeployError('trial postgres did not become ready within 60s');
      await deps.sleep(2000);
    }

    const stamp = record.startedAt.replace(/[:.]/g, '-');
    const backupPath = join(deps.backupDir, `${stamp}-${record.headSha.slice(0, 7)}.dump`);
    try {
      await mustRun(deps, ['docker', ...composeArgs('exec', '-T', 'postgres',
        'pg_dump', '-U', 'kanso_relay', '-d', 'kanso_relay_trial', '-Fc')],
      'pg_dump backup of the trial database', { stdoutFile: backupPath });
    } catch (err) { try { unlinkSync(backupPath); } catch { /* no partial file */ } throw err; }
    try { chmodSync(backupPath, 0o600); } catch { /* Windows ACL via home dir */ }
    const size = statSync(backupPath).size;
    if (size === 0) throw new DeployError(`pg_dump produced an empty backup at ${backupPath}; stopping before any change`);
    record.backup = {
      path: backupPath, bytes: size,
      sha256: createHash('sha256').update(readFileSync(backupPath)).digest('hex'),
    };
    deps.log(`backup: ${backupPath} (${size} bytes, sha256 ${record.backup.sha256.slice(0, 16)}…)`);

    const gate = migrationGate(repo, await appliedMigrations(deps));
    record.pendingMigrations = gate.pending;
    if (gate.unknownApplied.length > 0) {
      throw new DeployError(`database has migrations not in this checkout [${gate.unknownApplied.join(', ')}] — `
        + 'the trial DB is ahead of the approved SHA; refusing to downgrade. Deploy a newer approved SHA instead.');
    }
    if (gate.pending.length > 0 && !opts.allowMigrations) {
      throw new DeployError(`migration gate: ${gate.pending.length} pending migration(s) [${gate.pending.join(', ')}]. `
        + 'Nothing was built or restarted; the backup above is kept. Re-run with --allow-migrations only with Owner approval for these migrations.');
    }
    if (gate.pending.length > 0) deps.log(`applying ${gate.pending.length} approved migration(s) via the api entrypoint: ${gate.pending.join(', ')}`);

    await mustRun(deps, ['docker', ...composeArgs('build', 'api', 'web')], 'build api+web images');
    await mustRun(deps, ['docker', ...composeArgs('up', '-d', 'api', 'web')], 'restart api+web');
    await waitHealthy(deps, record);

    const ids = (await mustRun(deps, ['docker', ...composeArgs('ps', '-q', 'api', 'web', 'postgres')], 'list trial containers'))
      .stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (ids.length > 0) {
      const inspected = await mustRun(deps, ['docker', '--context', 'default', 'inspect', '--format',
        '{{index .Config.Labels "com.docker.compose.service"}} {{.Image}}', ...ids], 'inspect trial image IDs');
      record.images = Object.fromEntries(inspected.stdout.split(/\r?\n/).filter(Boolean)
        .map((line) => { const [service, image] = line.trim().split(/\s+/); return [service, image]; }));
    }
    record.result = 'deployed';
    deps.log(`deployed ${record.headSha.slice(0, 12)}; health ok on 127.0.0.1:${record.webPort}`);
    return record;
  } catch (err) {
    record.result = 'failed';
    record.error = err.message;
    throw err;
  } finally {
    record.finishedAt = deps.now().toISOString();
    if (!opts.dryRun) {
      try {
        mkdirSync(deps.backupDir, { recursive: true, mode: 0o700 });
        const logPath = join(deps.backupDir, 'deploy-log.jsonl');
        writeFileSync(logPath, `${JSON.stringify(record)}\n`, { flag: 'a', mode: 0o600 });
        deps.log(`deploy log: ${logPath}`);
      } catch { /* logging must never mask the deploy result */ }
    }
    release?.();
  }
}

const HELP = `KANSO Relay trial deploy (M8.6) — one command, trial stack only.
  node scripts/deploy-trial.mjs --dry-run [--sha <full-40-char-sha>]
  node scripts/deploy-trial.mjs --sha <full-40-char-sha> [--allow-migrations]
Lock -> clean checkout at approved SHA -> pg_dump backup outside repo
(~/.kanso-relay/trial-deploy, override KANSO_RELAY_BACKUP_DIR) ->
migration gate -> build/restart api+web -> health poll -> JSON log.
No automatic DB rollback. Run from repo root on the Windows trial host
(PowerShell, Docker Desktop; WSL integration not required).
See docs/deployment/deploy-trial.md.`;

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    console.error(`deploy-trial: ${err.message}`); process.exit(2);
  }
  if (opts.help) { console.log(HELP); return; }
  const deps = {
    run: defaultRun,
    backupDir: resolveBackupDir(),
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }),
    healthTimeoutMs: 120_000,
    log: (line) => console.log(`deploy-trial: ${line}`),
    fetchHealth: async (url) => {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      const body = await res.json().catch(() => ({}));
      return { ok: res.ok && body.status === 'ok', status: res.status, body: { status: body.status, database: body.database } };
    },
  };
  try {
    await deploy(opts, deps);
  } catch (err) {
    console.error(`deploy-trial: FAILED — ${err.message}`);
    process.exit(1);
  }
}

/** Entry-point check for Windows paths too; platform injectable for tests. */
export function isMainModule(argv1, moduleUrl, platform = process.platform) {
  if (!argv1) return false;
  return pathToFileURL(argv1, { windows: platform === 'win32' }).href === moduleUrl;
}

if (isMainModule(process.argv[1], import.meta.url)) {
  await main();
}
