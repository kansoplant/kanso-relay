import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

const root = join(import.meta.dirname, '..');
const repoRoot = join(root, '..', '..');

async function read(relativePath) {
  return readFile(join(root, relativePath), 'utf8');
}

test('Windows local template contains references and safe defaults only', async () => {
  const source = await read('templates/windows/watcher.local.template.json');
  const config = JSON.parse(source);

  assert.equal(config.version, 1);
  assert.equal(config.pool.autoLaunchEnabled, false);
  assert.equal(config.relay.tokenFile, '__RELAY_TOKEN_FILE__');
  assert.equal(config.pool.tokenFile, '__POOL_TOKEN_FILE__');
  assert.equal(config.orca.workspace, '__WORKSPACE__');
  assert.doesNotMatch(source, /kr_[A-Za-z0-9_-]+/);
  assert.doesNotMatch(source, /"token"\s*:/i);
});

test('Windows runner maps exact local state and never reads token contents', async () => {
  const source = await read('templates/windows/start-orca-watcher.ps1');

  for (const variable of [
    'ORCA_WORKSPACE',
    'ORCA_RECIPIENT_HANDLE',
    'KANSO_RELAY_TOKEN_FILE',
    'KANSO_POOL_TOKEN_FILE',
    'WAKE_PID_PATH',
    'WAKE_STATE_PATH',
    'WAKE_SESSION_STATE_PATH',
  ]) {
    assert.match(source, new RegExp(variable));
  }
  assert.doesNotMatch(source, /Get-Content[^\r\n]*(TOKEN|tokenFile)/);
  assert.match(source, /apps\\orca-wake\\bin\\orca-wake\.mjs/);
});

test('installer refuses an unignored local directory and task registration is explicit', async () => {
  const installer = await read('scripts/install-windows.ps1');
  const task = await read('templates/windows/register-orca-watcher-task.ps1');
  const gitignore = await readFile(join(repoRoot, '.gitignore'), 'utf8');

  assert.match(installer, /check-ignore --quiet -- '\.local\/probe'/);
  assert.match(installer, /\[switch\]\$RegisterScheduledTask/);
  assert.match(installer, /\[switch\]\$EnableAutoLaunch/);
  assert.match(task, /RestartCount 5/);
  assert.match(task, /MultipleInstances IgnoreNew/);
  assert.match(gitignore, /^\.local\/$/m);
  assert.match(gitignore, /^Private_Token\/$/m);
});
