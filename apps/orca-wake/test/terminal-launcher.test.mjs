import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildLaunchCommand,
  classifyTerminalStatus,
  createTerminalLauncher,
  validateLauncherBin,
  LaunchError,
} from '../src/terminal-launcher.mjs';

const WORKSPACE = 'C:\\work\\Kanso_Relay';

function fakeExec(handler) {
  const calls = [];
  const execImpl = async (cmd, args) => {
    calls.push({ cmd, args });
    return handler(cmd, args);
  };
  return { calls, execImpl };
}

test('launch creates terminal in exact worktree with exact codex-tk N update-override argv', async () => {
  const { calls, execImpl } = fakeExec(async () => ({
    code: 0,
    stdout: JSON.stringify({ result: { terminal: { handle: 'term-abc' } } }),
    stderr: '',
  }));
  const launcher = createTerminalLauncher({
    orcaBin: 'orca.exe',
    workspacePath: WORKSPACE,
    execImpl,
  });
  const { handle } = await launcher.launch({ launcherProfile: 3 });
  assert.equal(handle, 'term-abc');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'orca.exe');
  assert.deepEqual(calls[0].args, [
    'terminal',
    'create',
    '--worktree',
    `path:${WORKSPACE}`,
    '--title',
    'KANSO Relay agent',
    '--command',
    'codex-tk 3 -c check_for_update_on_startup=false',
    '--json',
  ]);
});

test('launch rejects non-integer launcherProfile without spawning', async () => {
  const { calls, execImpl } = fakeExec(async () => ({ code: 0, stdout: '{}', stderr: '' }));
  const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
  for (const bad of ['3', 3.5, 0, -2, '3; rm -rf /', null, undefined]) {
    await assert.rejects(
      launcher.launch({ launcherProfile: bad }),
      (err) => err instanceof LaunchError,
    );
  }
  assert.equal(calls.length, 0);
});

test('malicious or missing receipt handle fails closed', async () => {
  for (const stdout of [
    JSON.stringify({ result: { terminal: { handle: 'x; evil' } } }),
    JSON.stringify({ result: { terminal: { handle: 'a'.repeat(500) } } }),
    JSON.stringify({ result: {} }),
    'not json at all',
    '',
  ]) {
    const { execImpl } = fakeExec(async () => ({ code: 0, stdout, stderr: '' }));
    const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
    await assert.rejects(
      launcher.launch({ launcherProfile: 3 }),
      (err) => err instanceof LaunchError,
    );
  }
});

test('terminal create non-zero exit is terminal_launch_failed', async () => {
  const { execImpl } = fakeExec(async () => ({
    code: 1,
    stdout: '',
    stderr: 'boom with secret-looking text',
  }));
  const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
  await assert.rejects(launcher.launch({ launcherProfile: 3 }), (err) => {
    assert.equal(err.code, 'terminal_launch_failed');
    assert.ok(!err.message.includes('secret-looking'));
    return true;
  });
});

test('validateLauncherBin rejects shell text', () => {
  assert.equal(validateLauncherBin('codex-tk'), 'codex-tk');
  assert.equal(validateLauncherBin('C:\\tools\\codex-tk.cmd'), 'C:\\tools\\codex-tk.cmd');
  for (const bad of ['codex-tk; evil', 'codex tk', '$(evil)', 'codex-tk|cat', '']) {
    assert.throws(() => validateLauncherBin(bad), (err) => err instanceof LaunchError);
  }
});

test('listHandles parses terminal list and drops invalid handles', async () => {
  const { calls, execImpl } = fakeExec(async () => ({
    code: 0,
    stdout: JSON.stringify({
      result: {
        terminals: [
          { handle: 'term-1' },
          { handle: 'bad handle!' },
          { id: 'term-2' },
          {},
        ],
      },
    }),
    stderr: '',
  }));
  const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
  assert.deepEqual(await launcher.listHandles(), ['term-1', 'term-2']);
  assert.deepEqual(calls[0].args, [
    'terminal',
    'list',
    '--worktree',
    `path:${WORKSPACE}`,
    '--json',
  ]);
});

test('launch command is exact and caller config/command input cannot alter it', async () => {
  assert.equal(
    buildLaunchCommand('codex-tk', 7),
    'codex-tk 7 -c check_for_update_on_startup=false',
  );
  const { calls, execImpl } = fakeExec(async () => ({
    code: 0,
    stdout: JSON.stringify({ result: { terminal: { handle: 'term-x' } } }),
    stderr: '',
  }));
  const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
  await launcher.launch({
    launcherProfile: 3,
    command: 'codex-tk 3; evil',
    config: 'check_for_update_on_startup=true',
    args: ['-c', 'model=evil'],
    codexTkBin: 'evil',
  });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].args[calls[0].args.indexOf('--command') + 1],
    'codex-tk 3 -c check_for_update_on_startup=false',
  );
});

test('terminalStatus classifies ready/started/blocked/unknown/exited', async () => {
  const rows = [
    { handle: 't-ready', status: 'tui-idle' },
    { handle: 't-agent', agentStatus: 'agent-ready' },
    { handle: 't-work', state: 'working' },
    { handle: 't-menu', status: 'action-required' },
    { handle: 't-held', deliveryStatus: 'recipient_delivery_held' },
    { handle: 't-weird', status: 'something-else' },
    { handle: 't-none' },
  ];
  const { execImpl } = fakeExec(async () => ({
    code: 0,
    stdout: JSON.stringify({ result: { terminals: rows } }),
    stderr: '',
  }));
  const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
  assert.equal(await launcher.terminalStatus('t-ready'), 'ready');
  assert.equal(await launcher.terminalStatus('t-agent'), 'ready');
  assert.equal(await launcher.terminalStatus('t-work'), 'started');
  assert.equal(await launcher.terminalStatus('t-menu'), 'blocked');
  assert.equal(await launcher.terminalStatus('t-held'), 'blocked');
  assert.equal(await launcher.terminalStatus('t-weird'), 'unknown');
  assert.equal(await launcher.terminalStatus('t-none'), 'unknown');
  assert.equal(await launcher.terminalStatus('t-gone'), 'exited');
  assert.equal(classifyTerminalStatus(null), 'unknown');
  assert.equal(classifyTerminalStatus(' TUI-IDLE '), 'ready');
});
