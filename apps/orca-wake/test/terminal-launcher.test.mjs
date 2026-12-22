import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildLaunchCommand,
  classifyAgentReadiness,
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

test('launch creates an exact-worktree shell then sends the fixed codex-tk command', async () => {
  const { calls, execImpl } = fakeExec(async (_cmd, args) => {
    if (args[1] === 'create') return {
      code: 0, stdout: JSON.stringify({ result: { terminal: { handle: 'term-abc' } } }), stderr: '',
    };
    return { code: 0, stdout: JSON.stringify({ accepted: true }), stderr: '' };
  });
  const launcher = createTerminalLauncher({
    orcaBin: 'orca.exe',
    workspacePath: WORKSPACE,
    execImpl,
  });
  const { handle } = await launcher.launch({ launcherProfile: 5 });
  assert.equal(handle, 'term-abc');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, 'orca.exe');
  assert.deepEqual(calls[0].args, [
    'terminal',
    'create',
    '--worktree',
    `path:${WORKSPACE}`,
    '--title',
    'KANSO Relay agent',
    '--json',
  ]);
  assert.deepEqual(calls[1].args, [
    'terminal', 'send', '--terminal', 'term-abc', '--text',
    'codex-tk 5 -c check_for_update_on_startup=false', '--enter', '--json',
  ]);
});

test('launch rejects invalid launcherProfile without spawning', async () => {
  const { calls, execImpl } = fakeExec(async () => ({ code: 0, stdout: '{}', stderr: '' }));
  const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
  for (const bad of [
    '3',
    3.5,
    0,
    -2,
    Number.MAX_SAFE_INTEGER + 1,
    '3; rm -rf /',
    null,
    undefined,
  ]) {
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
    launcher.launch({ launcherProfile: 5 }),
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
  await assert.rejects(launcher.launch({ launcherProfile: 5 }), (err) => {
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

test('listHandles parses supported handle fields in the exact-workspace list', async () => {
  const { calls, execImpl } = fakeExec(async () => ({
    code: 0,
    stdout: JSON.stringify({
      result: {
        terminals: [
          { handle: 'term-1' },
          { id: 'term-2' },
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

test('listHandles rejects incomplete terminal observations', async () => {
  for (const response of [
    { result: { terminals: [], truncated: true } },
    { result: { terminals: [], hostScope: { omittedHostIds: ['remote-1'] } } },
    { result: { terminals: [] }, hostScope: { omittedHostIds: ['remote-1'] } },
  ]) {
    const { execImpl } = fakeExec(async () => ({
      code: 0, stdout: JSON.stringify(response), stderr: '',
    }));
    const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
    await assert.rejects(launcher.listHandles(), { code: 'incomplete_terminal_list' });
  }
});

test('malformed terminal rows cannot be filtered into false absence evidence', async () => {
  for (const row of [{}, { handle: 'bad handle!' }, null]) {
    const { execImpl } = fakeExec(async () => ({ code: 0,
      stdout: JSON.stringify({ result: { terminals: [{ handle: 'term-1' }, row] } }), stderr: '' }));
    const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
    await assert.rejects(launcher.listHandles(), { code: 'invalid_terminal_list' });
  }
});

test('launch command is exact and caller config/command input cannot alter it', async () => {
  assert.equal(
    buildLaunchCommand('codex-tk', 5),
    'codex-tk 5 -c check_for_update_on_startup=false',
  );
  for (const bad of ['3', 3.5, 0, -2, Number.MAX_SAFE_INTEGER + 1, '3; whoami']) {
    assert.throws(
      () => buildLaunchCommand('codex-tk', bad),
      (err) => err instanceof LaunchError && err.code === 'invalid_launcher_profile',
    );
  }
  const { calls, execImpl } = fakeExec(async (_cmd, args) => {
    if (args[1] === 'create') {
      return { code: 0, stdout: JSON.stringify({ result: { terminal: { handle: 'term-x' } } }), stderr: '' };
    }
    return { code: 0, stdout: JSON.stringify({ accepted: true }), stderr: '' };
  });
  const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
  await launcher.launch({
    launcherProfile: 5,
    command: 'codex-tk 3; evil',
    config: 'check_for_update_on_startup=true',
    args: ['-c', 'model=evil'],
    codexTkBin: 'evil',
  });
  assert.equal(calls.length, 2);
  assert.equal(
    calls[1].args[calls[1].args.indexOf('--text') + 1],
    'codex-tk 5 -c check_for_update_on_startup=false',
  );
});

// Production-shaped `orca worktree ps --agent-wait --json` envelope:
// unrelated worktrees and agents ride along and must never classify
// the launched handle.
function psEnvelope(exactAgents, extraWorktrees = []) {
  return {
    ok: true,
    result: {
      worktrees: [
        {
          path: 'C:\\work\\other-project',
          agents: [
            {
              address: 'term-other',
              state: 'done',
              programStatus: { state: 'done', observedAt: 1797090000000 },
              hasLivePty: true,
              agentWait: null,
            },
            {
              address: 't-ready',
              state: 'working',
              agentWait: 'action-required',
            },
          ],
        },
        { path: 'c:/work/kanso_relay/', agents: exactAgents },
        ...extraWorktrees,
      ],
    },
  };
}

test('terminalStatus uses worktree ps --agent-wait envelope scoped to exact worktree', async () => {
  const envelope = psEnvelope([
    {
      address: 't-ready',
      state: 'tui-idle',
      programStatus: { state: 'idle', observedAt: 1797090000000 },
      hasLivePty: true,
      agentWait: null,
    },
    // Bare-string programStatus stays tolerated.
    { address: 't-agent', programStatus: 'agent-ready' },
    {
      address: 't-work',
      state: 'working',
      programStatus: { state: 'idle', observedAt: 1797090000000 },
      hasLivePty: true,
      agentWait: null,
    },
    {
      address: 't-update',
      state: 'idle',
      programStatus: { state: 'ready', observedAt: 1797090000000 },
      hasLivePty: true,
      agentWait: { reason: 'agent-update-prompt' },
    },
    { address: 't-menu', state: 'idle', agentWait: 'action-required' },
    { address: 't-trust', state: 'idle', agentWait: { reason: 'trust-prompt' } },
    { address: 't-trust2', state: 'idle', agentWait: { reason: 'workspace-trust-required' } },
    { address: 't-weird', state: 'something-else', agentWait: 'mystery' },
    { address: 't-none' },
  ]);
  const { calls, execImpl } = fakeExec(async () => ({
    code: 0,
    stdout: JSON.stringify(envelope),
    stderr: '',
  }));
  const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
  assert.equal(await launcher.terminalStatus('t-ready'), 'ready');
  assert.deepEqual(calls[0].args, ['worktree', 'ps', '--agent-wait', '--json']);
  assert.equal(await launcher.terminalStatus('t-agent'), 'ready');
  assert.equal(await launcher.terminalStatus('t-work'), 'started');
  // Blocked agentWait wins over a ready-looking state.
  assert.equal(await launcher.terminalStatus('t-update'), 'blocked');
  assert.equal(await launcher.terminalStatus('t-menu'), 'blocked');
  // Trust menus are blocked, never auto-answered/auto-trusted.
  assert.equal(await launcher.terminalStatus('t-trust'), 'blocked');
  assert.equal(await launcher.terminalStatus('t-trust2'), 'blocked');
  assert.equal(await launcher.terminalStatus('t-weird'), 'unknown');
  assert.equal(await launcher.terminalStatus('t-none'), 'unknown');
  // Present only in an unrelated worktree: never classified from it.
  assert.equal(await launcher.terminalStatus('term-other'), 'absent');
  assert.equal(await launcher.terminalStatus('t-gone'), 'absent');
  assert.equal(classifyTerminalStatus(null), 'unknown');
  assert.equal(classifyTerminalStatus(' TUI-IDLE '), 'ready');
  assert.equal(
    classifyAgentReadiness({ state: 'idle', agentWait: { reason: 'action-required' } }),
    'blocked',
  );
});

// Byte-for-shape copy of the live Orca idle row (2026-12-12 probe):
// programStatus is an object, agentWait is null, PTY is live.
const LIVE_IDLE_ROW = {
  address: 't-live-idle',
  state: 'done',
  programStatus: { state: 'done', observedAt: 1797090000000 },
  hasLivePty: true,
  mainAgent: true,
  activity: { lastOutputAt: 1797089999000, turnActive: false },
  agentWait: null,
};

test('live-probe idle row (done + live PTY) classifies ready', async () => {
  assert.equal(classifyAgentReadiness(LIVE_IDLE_ROW), 'ready');
  const envelope = psEnvelope([
    LIVE_IDLE_ROW,
    // done on a dead or missing PTY fails closed.
    { ...LIVE_IDLE_ROW, address: 't-done-dead', hasLivePty: false },
    { ...LIVE_IDLE_ROW, address: 't-done-nopty', hasLivePty: undefined },
    // Blocked agentWait object wins over done-ready.
    {
      ...LIVE_IDLE_ROW,
      address: 't-done-blocked',
      agentWait: { reason: 'action-required' },
    },
    // Unrecognized agentWait object fails closed for done.
    {
      ...LIVE_IDLE_ROW,
      address: 't-done-wait',
      agentWait: { reason: 'mystery' },
    },
    // Explicit dead PTY overrides a ready-looking state.
    { address: 't-idle-dead', state: 'idle', hasLivePty: false },
  ]);
  const { execImpl } = fakeExec(async () => ({
    code: 0,
    stdout: JSON.stringify(envelope),
    stderr: '',
  }));
  const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
  assert.equal(await launcher.terminalStatus('t-live-idle'), 'ready');
  assert.equal(await launcher.terminalStatus('t-done-dead'), 'unknown');
  assert.equal(await launcher.terminalStatus('t-done-nopty'), 'unknown');
  assert.equal(await launcher.terminalStatus('t-done-blocked'), 'blocked');
  assert.equal(await launcher.terminalStatus('t-done-wait'), 'unknown');
  assert.equal(await launcher.terminalStatus('t-idle-dead'), 'unknown');
});

test('terminalStatus falls back to terminal wait when worktree ps omits the workspace', async () => {
  const { calls, execImpl } = fakeExec(async (cmd, args) => {
    if (args[0] === 'worktree') {
      return {
        code: 0,
        stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }),
        stderr: '',
      };
    }
    const handle = args[args.indexOf('--terminal') + 1];
    const waits = {
      't-idle': { handle, condition: 'tui-idle', satisfied: true, status: 'running' },
      't-menu': { handle, condition: 'tui-idle', satisfied: false, status: 'running' },
    };
    if (handle === 't-gone') return { code: 1, stdout: '', stderr: '' };
    return {
      code: 0,
      stdout: JSON.stringify({ ok: true, result: { wait: waits[handle] } }),
      stderr: '',
    };
  });
  const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });

  assert.equal(await launcher.terminalStatus('t-idle'), 'ready');
  assert.deepEqual(calls[1].args, [
    'terminal',
    'wait',
    '--terminal',
    't-idle',
    '--for',
    'tui-idle',
    '--timeout-ms',
    '5000',
    '--json',
  ]);
  assert.equal(await launcher.terminalStatus('t-menu'), 'blocked');
  assert.equal(await launcher.terminalStatus('t-gone'), 'absent');
});

test('terminalStatus fails closed on ambiguity and missing exact worktree', async () => {
  const cases = [
    // Duplicate address rows in the exact worktree.
    psEnvelope([
      { address: 't-dup', state: 'idle' },
      { address: 't-dup', state: 'working' },
    ]),
    // Duplicate exact-worktree entries carrying the handle.
    psEnvelope([{ address: 't-dup', state: 'idle' }], [
      {
        path: 'C:\\work\\Kanso_Relay',
        agents: [{ address: 't-dup', state: 'idle' }],
      },
    ]),
  ];
  for (const envelope of cases) {
    const { execImpl } = fakeExec(async () => ({
      code: 0,
      stdout: JSON.stringify(envelope),
      stderr: '',
    }));
    const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
    assert.equal(await launcher.terminalStatus('t-dup'), 'blocked');
  }
  // No exact worktree in the envelope at all.
  const { execImpl } = fakeExec(async () => ({
    code: 0,
    stdout: JSON.stringify({
      ok: true,
      result: {
        worktrees: [
          {
            path: 'C:\\work\\other-project',
            agents: [{ address: 't-ready', state: 'idle' }],
          },
        ],
      },
    }),
    stderr: '',
  }));
  const launcher = createTerminalLauncher({ workspacePath: WORKSPACE, execImpl });
  assert.equal(await launcher.terminalStatus('t-ready'), 'absent');
});
