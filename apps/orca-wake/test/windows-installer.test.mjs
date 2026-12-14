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

  assert.equal(config.version, 2);
  assert.equal(config.instance, '__INSTANCE_NAME__');
  assert.equal(config.adapter.workspace, '__ADAPTER_WORKSPACE__');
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
    'WAKE_INSTANCE_NAME',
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
  assert.match(source, /ORCA_TERMINAL_HANDLE is required/);
});

test('Windows supervisor creates an Orca-owned controller and bounds restarts', async () => {
  const source = await read('templates/windows/supervise-orca-watcher.ps1');

  assert.match(source, /terminal create/);
  assert.match(source, /KANSO Relay watcher controller/);
  assert.match(source, /\$instanceName/);
  assert.match(source, /Controller state belongs to another watcher instance/);
  assert.match(source, /Get-WatcherHealth/);
  assert.match(source, /restart-limit-reached/);
  assert.match(source, /terminal close --terminal/);
  assert.match(source, /ConvertTo-MsysCommandArgument/);
  assert.match(source, /\^\(\[A-Za-z\]\):\/\(\.\*\)\$/);
  assert.doesNotMatch(source, /\$controllerCommand\s*=\s*"& /);
  assert.doesNotMatch(source, /ORCA_TERMINAL_HANDLE\s*=/);
});

test('Windows operator guide documents visible-controller lifecycle safely', async () => {
  const source = await read('templates/windows/operator-guide.md');

  assert.match(source, /leave the controller terminal open/i);
  assert.match(source, /Five attempts inside 15 minutes/);
  assert.match(source, /stop the exact .* task[\s\S]*first/i);
  assert.match(source, /Pending Relay entries are not\s+lost/);
  assert.match(source, /Never[\s\S]*another instance's controller/);
  assert.doesNotMatch(source, /kr_[A-Za-z0-9_-]+/);
});

test('installer refuses an unignored local directory and task supervises the controller', async () => {
  const installer = await read('scripts/install-windows.ps1');
  const task = await read('templates/windows/register-orca-watcher-task.ps1');
  const gitignore = await readFile(join(repoRoot, '.gitignore'), 'utf8');

  assert.match(installer, /check-ignore --quiet -- '\.local\/probe'/);
  assert.match(installer, /\[string\]\$InstanceName/);
  assert.match(installer, /\.local\\orca-wake\\/);
  assert.match(installer, /KANSO Relay Orca Watcher - \$InstanceName/);
  assert.match(installer, /__ADAPTER_WORKSPACE__/);
  assert.match(installer, /__INSTANCE_NAME__/);
  assert.match(installer, /targetWorkspace = \$workspacePath/);
  assert.match(installer, /\[switch\]\$RegisterScheduledTask/);
  assert.match(installer, /\[switch\]\$EnableAutoLaunch/);
  assert.match(installer, /supervise-orca-watcher\.ps1/);
  assert.match(installer, /operator-guide\.md/);
  assert.match(installer, /operatorGuidePath = \$operatorGuidePath/);
  assert.match(task, /supervise-orca-watcher\.ps1/);
  assert.match(task, /KANSO Relay Orca Watcher - \$instanceName/);
  assert.doesNotMatch(task, /start-orca-watcher\.ps1.*-Mode Watch/);
  assert.match(task, /RestartCount 5/);
  assert.match(task, /MultipleInstances IgnoreNew/);
  assert.match(gitignore, /^\.local\/$/m);
  assert.match(gitignore, /^Private_Token\/$/m);
});
