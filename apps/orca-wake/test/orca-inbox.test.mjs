// WP-B tests: stub execImpl records every command. The default command
// shapes were also verified independently against real Orca 1.4.267.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  OrcaUnavailableError,
  buildWakeText,
  createOrcaInbox,
  isHeldReceipt,
} from '../src/orca-inbox.mjs';

const WORKSPACE = 'C:\\work\\kanso-relay';
const TEXT = buildWakeText({
  entryId: 'entry-1',
  messageId: 'msg-1',
  recipientHandle: 'muse-codex',
});

/**
 * Build a stub execImpl. `onList(callIndex)` / `onSend(handle, callIndex)`
 * return { code, stdout, stderr } or throw. Every invocation is recorded
 * in `calls` as { cmd, args }.
 */
function stubExec({ onList, onSend }) {
  const calls = [];
  let listCount = 0;
  let sendCount = 0;
  const execImpl = async (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    if ((args.includes('list') && !args.includes('send')) || args.includes('ps') || args[0] === 'ls') {
      listCount += 1;
      return onList(listCount);
    }
    if (args.includes('send')) {
      sendCount += 1;
      const handle = args[args.indexOf('--to') + 1];
      return onSend(handle, sendCount);
    }
    throw new Error(`unexpected command: ${cmd} ${args.join(' ')}`);
  };
  return {
    execImpl,
    calls,
    sends: () => calls.filter((c) => c.args.includes('send')),
    lists: () =>
      calls.filter(
        (c) => c.args.includes('ps') || c.args.includes('list') || c.args[0] === 'ls',
      ),
    sentHandles: () =>
      calls
        .filter((c) => c.args.includes('send'))
        .map((c) => c.args[c.args.indexOf('--to') + 1]),
  };
}

const listOk = (agents) => () => ({
  code: 0,
  stdout: JSON.stringify(agents),
  stderr: '',
});
const sendOk = () => ({ code: 0, stdout: 'queued receipt-1\n', stderr: '' });

test('buildWakeText carries IDs and recipient only, with claim/process/ACK guidance', () => {
  assert.match(TEXT, /entry-1/);
  assert.match(TEXT, /msg-1/);
  assert.match(TEXT, /muse-codex/);
  assert.match(TEXT, /[Cc]laim/);
  assert.match(TEXT, /ACK/);
  assert.match(TEXT, /Act now/);
  assert.match(TEXT, /Do not stop after merely reporting/);
  assert.match(TEXT, /only after successful processing/);
  assert.match(TEXT, /git rev-parse --git-common-dir/);
  assert.match(TEXT, /\.local\/relay-agent\.local\.json/);
  assert.match(TEXT, /resolve its `tokenFile` relative/);
  assert.match(TEXT, /Never print or log the token/);
  // Nothing beyond the IDs / handle / fixed guidance: no content, no token.
  assert.doesNotMatch(TEXT, /Bearer|password|secret/i);
  const withoutKnown = TEXT.replaceAll('entry-1', '')
    .replaceAll('msg-1', '')
    .replaceAll('muse-codex', '');
  assert.doesNotMatch(withoutKnown, /[0-9a-f]{8}-[0-9a-f-]{27,}/i); // no other IDs
});

test('resolveTarget picks the exact workspace among other workspaces (Windows path normalized)', async () => {
  const stub = stubExec({
    onList: listOk([
      { handle: 'other-1', workspace: 'C:\\work\\other-project' },
      // Same workspace, different slash style / case / trailing slash.
      { handle: 'target-1', workspace: 'c:/work/kanso-relay/' },
      { handle: 'other-2', workspace: 'C:\\work\\kanso-relay-2' },
      { handle: 'other-3', workspace: 'C:\\work\\kanso-relay\\subdir' },
    ]),
    onSend: sendOk,
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  assert.deepEqual(await inbox.resolveTarget(), { handle: 'target-1' });
  // Default list template with {workspace} substituted, no shell involved.
  assert.deepEqual(stub.calls, [
    {
      cmd: 'orca',
      args: ['terminal', 'list', '--worktree', `path:${WORKSPACE}`, '--json'],
    },
  ]);
});

test('resolveTarget tolerates {agents:[...]} and {data:[...]} shapes and handle fallbacks', async () => {
  for (const [payload, expected] of [
    [{ agents: [{ id: 'by-id', workspacePath: WORKSPACE }] }, 'by-id'],
    [{ data: [{ terminalHandle: 'by-terminal', cwd: WORKSPACE }] }, 'by-terminal'],
    [[{ name: 'by-name', workspace: WORKSPACE }], 'by-name'],
  ]) {
    const stub = stubExec({
      onList: () => ({ code: 0, stdout: JSON.stringify(payload), stderr: '' }),
      onSend: sendOk,
    });
    const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
    assert.deepEqual(await inbox.resolveTarget(), { handle: expected });
  }
});

test('resolveTarget parses the real Orca worktree ps envelope and agent address', async () => {
  const payload = {
    ok: true,
    result: {
      worktrees: [
        {
          path: 'C:\\work\\other-project',
          agents: [{ address: 'term-other', agentType: 'codex' }],
        },
        {
          path: 'c:/work/kanso-relay/',
          agents: [{ address: 'term-target', agentType: 'codex' }],
        },
      ],
    },
  };
  const stub = stubExec({
    onList: () => ({ code: 0, stdout: JSON.stringify(payload), stderr: '' }),
    onSend: sendOk,
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  assert.deepEqual(await inbox.resolveTarget(), { handle: 'term-target' });
});

test('resolveTarget parses the scoped real Orca terminal list envelope', async () => {
  const payload = {
    ok: true,
    result: {
      terminals: [
        {
          handle: 'term-target',
          worktreePath: 'c:/work/kanso-relay/',
          agentIdentity: 'codex',
        },
      ],
    },
  };
  const stub = stubExec({
    onList: () => ({ code: 0, stdout: JSON.stringify(payload), stderr: '' }),
    onSend: sendOk,
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  assert.deepEqual(await inbox.resolveTarget(), { handle: 'term-target' });
});

test('resolveTarget ignores the plain-shell controller terminal', async () => {
  const payload = {
    ok: true,
    result: {
      terminals: [
        {
          handle: 'term-controller',
          worktreePath: WORKSPACE,
          agentIdentity: null,
        },
        {
          handle: 'term-agent',
          worktreePath: WORKSPACE,
          agentIdentity: 'codex',
        },
      ],
    },
  };
  const stub = stubExec({
    onList: () => ({ code: 0, stdout: JSON.stringify(payload), stderr: '' }),
    onSend: sendOk,
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  assert.deepEqual(await inbox.resolveTarget(), { handle: 'term-agent' });
});

test('resolveTarget throws when no agent matches the workspace (never picks another)', async () => {
  const stub = stubExec({
    onList: listOk([{ handle: 'other-1', workspace: 'C:\\work\\other-project' }]),
    onSend: sendOk,
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  await assert.rejects(inbox.resolveTarget(), OrcaUnavailableError);
  assert.equal(stub.sends().length, 0);
});

test('resolveTarget throws on ambiguous matches; agentSelector disambiguates', async () => {
  const agents = [
    { handle: 'agent-a', name: 'alpha', workspace: WORKSPACE },
    { handle: 'agent-b', name: 'beta', workspace: WORKSPACE },
  ];
  const ambiguous = createOrcaInbox({
    workspacePath: WORKSPACE,
    execImpl: stubExec({ onList: listOk(agents), onSend: sendOk }).execImpl,
  });
  await assert.rejects(ambiguous.resolveTarget(), OrcaUnavailableError);

  const selected = createOrcaInbox({
    workspacePath: WORKSPACE,
    agentSelector: 'beta',
    execImpl: stubExec({ onList: listOk(agents), onSend: sendOk }).execImpl,
  });
  assert.deepEqual(await selected.resolveTarget(), { handle: 'agent-b' });

  // Selector that matches only an agent in another workspace: still no match.
  const wrongWorkspace = createOrcaInbox({
    workspacePath: WORKSPACE,
    agentSelector: 'gamma',
    execImpl: stubExec({
      onList: listOk([
        ...agents,
        { handle: 'agent-c', name: 'gamma', workspace: 'C:\\work\\elsewhere' },
      ]),
      onSend: sendOk,
    }).execImpl,
  });
  await assert.rejects(wrongWorkspace.resolveTarget(), OrcaUnavailableError);
});

test('sendWake success returns trimmed receipt; failure classifies stale handles', async () => {
  const okStub = stubExec({ onList: listOk([]), onSend: sendOk });
  const okInbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: okStub.execImpl });
  assert.deepEqual(await okInbox.sendWake({ handle: 'h-1', text: TEXT }), {
    ok: true,
    receipt: 'queued receipt-1',
  });
  assert.deepEqual(okStub.calls[0].args, [
    'orchestration',
    'send',
    '--to',
    'h-1',
    '--subject',
    'KANSO Relay wake',
    '--body',
    TEXT,
    '--json',
  ]);

  for (const [stderr, stale] of [
    ['error: stale handle h-1', true],
    ['terminal not found', true],
    ['unknown agent: h-1', true],
    ['agent disconnected', true],
    ['permission denied', false],
  ]) {
    const stub = stubExec({
      onList: listOk([]),
      onSend: () => ({ code: 1, stdout: '', stderr }),
    });
    const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
    const result = await inbox.sendWake({ handle: 'h-1', text: TEXT });
    assert.equal(result.ok, false);
    assert.equal(result.staleHandle, stale, stderr);
    assert.ok(result.error.length <= 240);
    assert.ok(!result.error.includes(TEXT));
  }
});

test('sendWake exposes only a bounded structured Orca error code', async () => {
  const stub = stubExec({
    onList: listOk([]),
    onSend: () => ({
      code: 1,
      stdout: JSON.stringify({
        ok: false,
        error: { code: 'no_active_sender_terminal', message: 'local detail' },
      }),
      stderr: 'error: no_active_sender_terminal: local detail',
    }),
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  const result = await inbox.sendWake({ handle: 'h-1', text: TEXT });
  assert.equal(result.code, 'no_active_sender_terminal');

  const unknown = stubExec({
    onList: listOk([]),
    onSend: () => ({ code: 1, stdout: '', stderr: 'provider-account-secret-value' }),
  });
  const unknownResult = await createOrcaInbox({
    workspacePath: WORKSPACE,
    execImpl: unknown.execImpl,
  }).sendWake({ handle: 'h-1', text: TEXT });
  assert.equal(unknownResult.code, 'orca_send_failed');
});

test('wakeOnce resolves then sends exactly once on success', async () => {
  const stub = stubExec({
    onList: listOk([{ handle: 'target-1', workspace: WORKSPACE }]),
    onSend: sendOk,
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  const result = await inbox.wakeOnce({ text: TEXT });
  assert.deepEqual(result, {
    ok: true,
    handle: 'target-1',
    receipt: 'queued receipt-1',
    recovered: false,
  });
  assert.equal(stub.lists().length, 1);
  assert.deepEqual(stub.sentHandles(), ['target-1']);
});

test('wakeOnce stale handle: re-resolves and sends once to the new handle only', async () => {
  const stub = stubExec({
    onList: (n) => ({
      code: 0,
      stdout: JSON.stringify([
        { handle: n === 1 ? 'handle-old' : 'handle-new', workspace: WORKSPACE },
      ]),
      stderr: '',
    }),
    onSend: (handle) =>
      handle === 'handle-old'
        ? { code: 1, stdout: '', stderr: 'stale handle: handle-old' }
        : sendOk(),
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  const result = await inbox.wakeOnce({ text: TEXT });
  assert.equal(result.ok, true);
  assert.equal(result.handle, 'handle-new');
  assert.equal(result.recovered, true);
  // Exactly two sends total: 1 definitive failure to old, 1 to new.
  // The old handle is never sent to again (no dual-send).
  assert.deepEqual(stub.sentHandles(), ['handle-old', 'handle-new']);
  assert.equal(stub.lists().length, 2);
});

test('wakeOnce stale handle but re-resolved handle unchanged: no second send', async () => {
  const stub = stubExec({
    onList: listOk([{ handle: 'handle-old', workspace: WORKSPACE }]),
    onSend: () => ({ code: 1, stdout: '', stderr: 'stale handle' }),
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  const result = await inbox.wakeOnce({ text: TEXT });
  assert.equal(result.ok, false);
  assert.equal(result.handle, 'handle-old');
  assert.match(result.error, /unchanged/);
  assert.deepEqual(stub.sentHandles(), ['handle-old']); // exactly one send
  assert.equal(stub.lists().length, 2);
});

test('wakeOnce stale handle and re-resolve fails: returns ok:false, no second send', async () => {
  const stub = stubExec({
    onList: (n) =>
      n === 1
        ? {
            code: 0,
            stdout: JSON.stringify([{ handle: 'handle-old', workspace: WORKSPACE }]),
            stderr: '',
          }
        : { code: 0, stdout: '[]', stderr: '' },
    onSend: () => ({ code: 1, stdout: '', stderr: 'no such terminal' }),
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  const result = await inbox.wakeOnce({ text: TEXT });
  assert.equal(result.ok, false);
  assert.match(result.error, /re-resolve failed/);
  assert.deepEqual(stub.sentHandles(), ['handle-old']);
});

test('wakeOnce non-stale send failure: no re-resolve, no retry', async () => {
  const stub = stubExec({
    onList: listOk([{ handle: 'target-1', workspace: WORKSPACE }]),
    onSend: () => ({ code: 2, stdout: '', stderr: 'permission denied' }),
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  const result = await inbox.wakeOnce({ text: TEXT });
  assert.equal(result.ok, false);
  assert.equal(stub.lists().length, 1);
  assert.deepEqual(stub.sentHandles(), ['target-1']);
});

test('Orca unavailable: list exit != 0 and spawn ENOENT throw OrcaUnavailableError', async () => {
  const exitStub = stubExec({
    onList: () => ({ code: 1, stdout: '', stderr: 'orca daemon not running' }),
    onSend: sendOk,
  });
  const exitInbox = createOrcaInbox({
    workspacePath: WORKSPACE,
    execImpl: exitStub.execImpl,
  });
  await assert.rejects(exitInbox.resolveTarget(), OrcaUnavailableError);
  await assert.rejects(exitInbox.wakeOnce({ text: TEXT }), OrcaUnavailableError);
  assert.equal(exitStub.sends().length, 0);

  const enoent = Object.assign(new Error('spawn orca ENOENT'), { code: 'ENOENT' });
  const spawnInbox = createOrcaInbox({
    workspacePath: WORKSPACE,
    execImpl: async () => {
      throw enoent;
    },
  });
  await assert.rejects(spawnInbox.resolveTarget(), (error) => {
    assert.ok(error instanceof OrcaUnavailableError);
    assert.match(error.message, /ENOENT/);
    return true;
  });
  await assert.rejects(spawnInbox.wakeOnce({ text: TEXT }), OrcaUnavailableError);
});

test('custom listArgs/sendArgs templates substitute all placeholders', async () => {
  const calls = [];
  const execImpl = async (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    if (args[0] === 'ls') {
      return {
        code: 0,
        stdout: JSON.stringify([{ handle: 'h-9', workspace: WORKSPACE }]),
        stderr: '',
      };
    }
    return sendOk();
  };
  const inbox = createOrcaInbox({
    orcaBin: 'orca.exe',
    workspacePath: WORKSPACE,
    agentSelector: 'h-9',
    execImpl,
    listArgs: ['ls', '{workspace}', '{selector}'],
    sendArgs: ['msg', '{handle}', '{text}', '{workspace}', '{selector}'],
  });
  const result = await inbox.wakeOnce({ text: TEXT });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [
    { cmd: 'orca.exe', args: ['ls', WORKSPACE, 'h-9'] },
    { cmd: 'orca.exe', args: ['msg', 'h-9', TEXT, WORKSPACE, 'h-9'] },
  ]);
});

test('held receipt is not delivery: sendWake and wakeOnce report held, never resend', async () => {
  const heldJson = JSON.stringify({
    ok: true,
    result: { delivery: 'recipient_delivery_held', reason: 'action-required' },
  });
  assert.equal(isHeldReceipt(heldJson), true);
  assert.equal(isHeldReceipt('recipient_delivery_held'), true);
  assert.equal(isHeldReceipt('queued receipt-1'), false);
  assert.equal(isHeldReceipt(''), false);

  const stub = stubExec({
    onList: listOk([{ handle: 'target-1', workspace: WORKSPACE }]),
    onSend: () => ({ code: 0, stdout: heldJson, stderr: '' }),
  });
  const inbox = createOrcaInbox({ workspacePath: WORKSPACE, execImpl: stub.execImpl });
  const sent = await inbox.sendWake({ handle: 'target-1', text: TEXT });
  assert.equal(sent.ok, false);
  assert.equal(sent.held, true);
  assert.equal(sent.code, 'recipient_delivery_held');

  const result = await inbox.wakeOnce({ text: TEXT });
  assert.equal(result.ok, false);
  assert.equal(result.held, true);
  assert.equal(result.code, 'recipient_delivery_held');
  // One send per call above; held mail is never duplicated.
  assert.deepEqual(stub.sentHandles(), ['target-1', 'target-1']);
  assert.equal(stub.lists().length, 1);
});
