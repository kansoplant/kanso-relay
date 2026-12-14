import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const appRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = join(appRoot, 'bin', 'orca-wake.mjs');

function runCli(command, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, command], {
      cwd: appRoot,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('precheck and diagnose observe watcher health without consuming restart ledger', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wake-cli-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sessionStatePath = join(dir, 'session.json');
  const pidPath = join(dir, 'missing-watcher.json');
  writeFileSync(sessionStatePath, `${JSON.stringify({
    version: 1,
    session: null,
    rotations: [],
    restarts: [],
  })}\n`);

  const server = createServer((request, response) => {
    assert.match(request.url ?? '', /^\/queue\?status=pending&limit=50$/);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ data: [], total: 0, limit: 50, offset: 0 }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert(address && typeof address === 'object');

  const env = {
    ...process.env,
    KANSO_RELAY_URL: `http://127.0.0.1:${address.port}`,
    KANSO_RELAY_TOKEN: 'simulated-test-token',
    ORCA_RECIPIENT_HANDLE: 'codex-coordinator-ks-relay',
    ORCA_WORKSPACE: '',
    WAKE_PID_PATH: pidPath,
    WAKE_SESSION_STATE_PATH: sessionStatePath,
  };

  for (const command of ['precheck', 'diagnose', 'precheck', 'diagnose']) {
    const result = await runCli(command, env);
    assert.equal(result.stderr, '');
    assert(command === 'precheck' ? result.code === 3 : result.code === 1);
    if (command === 'diagnose') {
      const report = JSON.parse(result.stdout);
      assert.equal(report.watcher.code, 'watcher_missing');
      assert.equal(report.watcher.restartPolicy.restart, true);
      assert.equal(report.watcher.restartPolicy.restartsInWindow, 0);
    }
  }

  const persisted = JSON.parse(readFileSync(sessionStatePath, 'utf8'));
  assert.deepEqual(persisted.restarts, []);
});

test('watch without an Orca sender context fails before creating runtime state', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-wake-cli-sender-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidPath = join(dir, 'watcher.json');
  const env = {
    ...process.env,
    ORCA_TERMINAL_HANDLE: '',
    KANSO_RELAY_TOKEN: 'simulated-test-token',
    ORCA_RECIPIENT_HANDLE: 'codex-coordinator-ks-relay',
    ORCA_WORKSPACE: dir,
    WAKE_PID_PATH: pidPath,
  };

  const result = await runCli('watch', env);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Missing or invalid ORCA_TERMINAL_HANDLE/);
  assert.throws(() => readFileSync(pidPath, 'utf8'));
});
