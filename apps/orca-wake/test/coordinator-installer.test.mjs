import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '../../..');
const installer = join(root, 'apps/orca-wake/scripts/install-coordinator.ps1');
const helpers = ['scripts/coordinator-session.mjs', 'scripts/relay-agent.mjs', 'scripts/relay-send.mjs',
  'apps/orca-wake/src/coordinator-store.mjs', 'apps/orca-wake/src/coordinator-checkpoint.mjs'];
function run(bin, args, cwd) {
  const result = spawnSync(bin, args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout;
}
function target() {
  const workspace = mkdtempSync(join(tmpdir(), 'coordinator-install-'));
  run('git', ['init', '-b', 'main'], workspace);
  writeFileSync(join(workspace, '.gitignore'), '.local/\n');
  writeFileSync(join(workspace, 'AGENTS.md'), '# Existing project rules\nPreserve these.\n');
  return workspace;
}
function install(workspace, ...extra) {
  return run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installer,
    '-Workspace', workspace, '-RecipientHandle', 'codex-coordinator-example',
    '-RelayUrl', 'https://relay.example.test', '-RelayTokenFile', 'C:\\secure\\placeholder.txt', ...extra], root);
}

test('installer wires complete dependency closure and reusable rules/config without secret values', () => {
  const main = readFileSync(join(root, 'apps/orca-wake/scripts/install-windows.ps1'), 'utf8');
  const helper = readFileSync(installer, 'utf8');
  assert.match(main, /install-coordinator\.ps1/);
  assert.match(main, /coordinator-handoff\.md/);
  for (const file of helpers) assert.ok(helper.includes(file));
  assert.match(helper, /check-ignore/);
  assert.doesNotMatch(helper, /Get-Content[^\n]*(RelayTokenFile|tokenFile)/);
  const rules = readFileSync(join(root, 'apps/orca-wake/templates/windows/coordinator-agents.md'), 'utf8');
  for (const required of ['checkpoint --file', 'retire --epoch', 'resume --epoch', 'AUTO_LAUNCH_ENABLED',
    'allowlist', 'idempotent', 'ORCA_TERMINAL_HANDLE', 'Pool acquire/activate/renew/release']) assert.ok(rules.includes(required));
});
test('another repository receives runnable helpers, preserved policy and rules; repeat install is idempotent',
  { skip: process.platform !== 'win32' }, () => {
    const workspace = target(); install(workspace);
    for (const file of helpers) {
      assert.equal(readFileSync(join(workspace, file), 'utf8'), readFileSync(join(root, file), 'utf8'));
      run(process.execPath, ['--check', join(workspace, file)], workspace);
    }
    const configPath = join(workspace, '.local/relay-agent.local.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(config.agentHandle, 'codex-coordinator-example');
    assert.equal(config.tokenEnvironmentVariable, 'KANSO_RELAY_TOKEN');
    assert.equal(config.tokenFile, 'C:\\secure\\placeholder.txt');
    assert.ok(existsSync(join(workspace, '.local/coordinator-handoff.md')));
    const policyPath = join(workspace, 'config/relay-agent.json');
    assert.deepEqual(JSON.parse(readFileSync(policyPath, 'utf8')).allowedSenders, ['muse-hanah']);
    const rules = readFileSync(join(workspace, 'AGENTS.md'), 'utf8');
    assert.match(rules, /Preserve these/); assert.match(rules, /coordinator-session\.mjs/);
    const module = join(workspace, 'apps/orca-wake/src/coordinator-store.mjs').replaceAll('\\', '/');
    run(process.execPath, ['--input-type=module', '-e', 'await import(' + JSON.stringify('file:///' + module) + ')'], workspace);
    writeFileSync(configPath, JSON.stringify({ ...config, agentHandle: 'registered-agent' }));
    writeFileSync(policyPath, JSON.stringify({ allowedSenders: ['approved-sender'], allowedRecipients: ['approved-recipient'] }));
    install(workspace, '-Force');
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).agentHandle, 'registered-agent');
    assert.deepEqual(JSON.parse(readFileSync(policyPath, 'utf8')).allowedSenders, ['approved-sender']);
    assert.equal(readFileSync(join(workspace, 'AGENTS.md'), 'utf8'), rules);
  });
test('installer WhatIf leaves another repository untouched', { skip: process.platform !== 'win32' }, () => {
  const workspace = target(); install(workspace, '-WhatIf');
  assert.equal(existsSync(join(workspace, 'scripts/relay-agent.mjs')), false);
  assert.equal(existsSync(join(workspace, '.local')), false);
  assert.equal(readFileSync(join(workspace, 'AGENTS.md'), 'utf8'), '# Existing project rules\nPreserve these.\n');
});
