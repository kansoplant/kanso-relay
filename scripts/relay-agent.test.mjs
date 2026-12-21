import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { RelayAgentError, resolveConfigPath, runRelayAgent } from './relay-agent.mjs';

const TOKEN = ['kr', 'test', 'token', 'value'].join('_');
const ENTRY_ID = 'entry-1';
const MESSAGE_ID = 'message-1';
const BATCH_ID = 'batch-1';

async function fixture({ allowedSenders = ['muse-hanah'], writePolicy = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'kanso-relay-agent-'));
  const local = path.join(root, '.local');
  const secrets = path.join(root, 'secrets');
  await mkdir(local, { recursive: true });
  await mkdir(secrets, { recursive: true });
  await writeFile(path.join(secrets, 'token.md'), `token: ${TOKEN}\n`, 'utf8');
  await writeFile(
    path.join(local, 'relay-agent.local.json'),
    JSON.stringify({
      relayUrl: 'http://127.0.0.1:43123',
      agentHandle: 'codex-coordinator-ks-relay',
      tokenEnvironmentVariable: 'KANSO_RELAY_TOKEN',
      tokenFile: '../secrets/token.md',
    }),
    'utf8',
  );
  if (writePolicy) {
    const configDirectory = path.join(root, 'config');
    await mkdir(configDirectory, { recursive: true });
    await writeFile(
      path.join(configDirectory, 'relay-agent.json'),
      JSON.stringify({ allowedSenders }),
      'utf8',
    );
  }
  return {
    cwd: root,
    env: { KANSO_RELAY_AGENT_CONFIG: path.join(local, 'relay-agent.local.json') },
  };
}

function response(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function queueBody() {
  return {
    data: [{ id: ENTRY_ID, messageId: MESSAGE_ID, status: 'pending' }],
    total: 1,
    limit: 100,
    offset: 0,
  };
}

function metadata(senderHandle = 'muse-hanah') {
  return { id: MESSAGE_ID, senderHandle, status: 'queued' };
}

function claimBody(senderHandle = 'muse-hanah') {
  return {
    batchId: BATCH_ID,
    count: 1,
    entries: [{ id: ENTRY_ID, messageId: MESSAGE_ID, status: 'claimed' }],
    messages: [{
      id: MESSAGE_ID,
      threadId: 'thread-1',
      senderHandle,
      createdAt: '2026-12-13T00:00:00.000Z',
      text: 'simulated instruction',
    }],
  };
}

test('one command preflights, claims, reads, ACKs, then returns content', async () => {
  const fx = await fixture();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
    if (url.includes('/queue?')) return response(200, queueBody());
    if (url.includes('/messages/')) return response(200, metadata());
    if (url.endsWith('/queue/claim')) return response(200, claimBody());
    if (url.endsWith('/queue/ack')) {
      assert.deepEqual(JSON.parse(options.body), {
        batchId: BATCH_ID,
        entryIds: [ENTRY_ID],
      });
      return response(200, { batchId: BATCH_ID, acked: [ENTRY_ID], missing: [] });
    }
    throw new Error(`unexpected URL ${url}`);
  };

  const result = await runRelayAgent({ ...fx, fetchImpl });
  assert.equal(result.status, 'processed');
  assert.equal(result.messages[0].text, 'simulated instruction');
  assert.deepEqual(result.acked, [ENTRY_ID]);
  assert.deepEqual(
    calls.map((call) => new URL(call.url).pathname),
    ['/queue', `/messages/${MESSAGE_ID}`, '/queue/claim', '/queue/ack'],
  );
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});

test('repeat run after success is idle without another claim or ACK', async () => {
  const fx = await fixture();
  let run = 1;
  let claimCalls = 0;
  let ackCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/queue?')) {
      return run === 1
        ? response(200, queueBody())
        : response(200, { data: [], total: 0, limit: 100, offset: 0 });
    }
    if (url.includes('/messages/')) return response(200, metadata());
    if (url.endsWith('/queue/claim')) {
      claimCalls += 1;
      return response(200, claimBody());
    }
    if (url.endsWith('/queue/ack')) {
      ackCalls += 1;
      return response(200, { batchId: BATCH_ID, acked: [ENTRY_ID], missing: [] });
    }
    throw new Error(`unexpected URL ${url}`);
  };

  assert.equal((await runRelayAgent({ ...fx, fetchImpl })).status, 'processed');
  run = 2;
  assert.deepEqual(await runRelayAgent({ ...fx, fetchImpl }), {
    status: 'idle',
    recipient: 'codex-coordinator-ks-relay',
    count: 0,
    messages: [],
    acked: [],
  });
  assert.equal(claimCalls, 1);
  assert.equal(ackCalls, 1);
});

test('unauthorized sender fails before claim and never ACKs', async () => {
  const fx = await fixture();
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('/queue?')) return response(200, queueBody());
    if (url.includes('/messages/')) return response(200, metadata('other-agent'));
    throw new Error('mutation must not be reached');
  };

  await assert.rejects(
    runRelayAgent({ ...fx, fetchImpl }),
    (error) => error instanceof RelayAgentError && error.code === 'sender_not_authorized',
  );
  assert.equal(calls.length, 2);
});

test('repo policy can authorize an Owner-approved additional sender', async () => {
  const fx = await fixture({ allowedSenders: ['muse-hanah', 'approved-agent'] });
  const fetchImpl = async (url) => {
    if (url.includes('/queue?')) return response(200, queueBody());
    if (url.includes('/messages/')) return response(200, metadata('approved-agent'));
    if (url.endsWith('/queue/claim')) return response(200, claimBody('approved-agent'));
    if (url.endsWith('/queue/ack')) {
      return response(200, { batchId: BATCH_ID, acked: [ENTRY_ID], missing: [] });
    }
    throw new Error(`unexpected URL ${url}`);
  };

  const result = await runRelayAgent({ ...fx, fetchImpl });
  assert.equal(result.status, 'processed');
  assert.equal(result.messages[0].senderHandle, 'approved-agent');
});

test('empty repo allowlist fails closed before contacting Relay', async () => {
  const fx = await fixture({ allowedSenders: [] });
  let calls = 0;
  await assert.rejects(
    runRelayAgent({
      ...fx,
      fetchImpl: async () => {
        calls += 1;
        throw new Error('must not contact Relay');
      },
    }),
    (error) => error.code === 'policy_invalid',
  );
  assert.equal(calls, 0);
});

test('missing repo policy fails closed before contacting Relay', async () => {
  const fx = await fixture({ writePolicy: false });
  let calls = 0;
  await assert.rejects(
    runRelayAgent({
      ...fx,
      fetchImpl: async () => {
        calls += 1;
        throw new Error('must not contact Relay');
      },
    }),
    (error) => error.code === 'policy_unavailable',
  );
  assert.equal(calls, 0);
});

test('claim is not retried; idempotent ACK has a bounded retry', async () => {
  const fx = await fixture();
  let claimCalls = 0;
  let ackCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/queue?')) return response(200, queueBody());
    if (url.includes('/messages/')) return response(200, metadata());
    if (url.endsWith('/queue/claim')) {
      claimCalls += 1;
      return response(200, claimBody());
    }
    if (url.endsWith('/queue/ack')) {
      ackCalls += 1;
      return response(503, { message: `temporary failure ${TOKEN}` });
    }
    throw new Error(`unexpected URL ${url}`);
  };

  await assert.rejects(runRelayAgent({ ...fx, fetchImpl }), (error) => {
    assert.equal(error.code, 'relay_request_failed');
    assert.equal(error.message.includes(TOKEN), false);
    assert.match(error.message, /\[redacted\]/);
    return true;
  });
  assert.equal(claimCalls, 1);
  assert.equal(ackCalls, 3);
});

test('non-retryable read failure is reported after one request', async () => {
  const fx = await fixture();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return response(401, { message: 'invalid token' });
  };

  await assert.rejects(
    runRelayAgent({ ...fx, fetchImpl }),
    (error) => error.code === 'relay_request_failed' && /401/.test(error.message),
  );
  assert.equal(calls, 1);
});

test('claim mismatch fails closed and does not ACK', async () => {
  const fx = await fixture();
  let ackCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes('/queue?')) return response(200, queueBody());
    if (url.includes('/messages/')) return response(200, metadata());
    if (url.endsWith('/queue/claim')) {
      return response(200, {
        ...claimBody(),
        entries: [{ id: 'unexpected-entry', messageId: 'unexpected-message' }],
      });
    }
    if (url.endsWith('/queue/ack')) ackCalls += 1;
    throw new Error(`unexpected URL ${url}`);
  };

  await assert.rejects(
    runRelayAgent({ ...fx, fetchImpl }),
    (error) => error.code === 'claim_mismatch',
  );
  assert.equal(ackCalls, 0);
});

// Platform-correct path fixtures: build every path with node:path so
// the same assertions hold on Windows (drive letters, backslashes)
// and POSIX. Never hardcode '/repo' or forward-slash joins.
test('config discovery uses git-common-dir, never branch-main search', () => {
  const calls = [];
  const repoRoot = path.resolve('repo-fixture');
  const worktree = path.resolve('repo-worktree-fixture');
  const git = (cmd, args) => {
    calls.push([cmd, args]);
    return `${path.join(repoRoot, '.git')}\n`;
  };
  const resolved = resolveConfigPath({ env: {}, cwd: worktree, git });
  assert.equal(
    resolved,
    path.join(repoRoot, '.local', 'relay-agent.local.json'),
  );
  assert.deepEqual(calls, [['git', ['rev-parse', '--git-common-dir']]]);
});

test('config discovery handles relative git-common-dir', () => {
  const worktree = path.resolve('repo-worktree-fixture');
  const resolved = resolveConfigPath({
    env: {},
    cwd: worktree,
    git: () => `.git\n`,
  });
  assert.equal(
    resolved,
    path.join(worktree, '.local', 'relay-agent.local.json'),
  );
});

test('explicit config path wins over git discovery', () => {
  const worktree = path.resolve('repo-worktree-fixture');
  const resolved = resolveConfigPath({
    env: { KANSO_RELAY_AGENT_CONFIG: path.join('custom', 'config.json') },
    cwd: worktree,
    git: () => { throw new Error('must not be called'); },
  });
  assert.equal(resolved, path.join(worktree, 'custom', 'config.json'));
});

test('--check reports allowlisted pending IDs without claim, ACK, content or token', async () => {
  const fx = await fixture();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ route: new URL(url).pathname, method: options.method });
    if (url.includes('/queue?')) return response(200, queueBody());
    if (url.includes('/messages/')) return response(200, { ...metadata(), text: 'simulated content excluded' });
    throw new Error('check must not mutate Relay');
  };
  const result = await runRelayAgent({ ...fx, fetchImpl, checkOnly: true });
  assert.equal(result.status, 'pending');
  assert.equal(result.count, 1);
  assert.deepEqual(result.pending, [{ entryId: ENTRY_ID, messageId: MESSAGE_ID }]);
  assert.deepEqual(result.messages, []);
  assert.deepEqual(result.acked, []);
  assert.deepEqual(calls, [{ route: '/queue', method: 'GET' }, { route: `/messages/${MESSAGE_ID}`, method: 'GET' }]);
  assert.equal(JSON.stringify(result).includes('simulated content excluded'), false);
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
});

test('--check rejects unauthorized senders and incomplete snapshots without mutations', async () => {
  for (const unauthorized of [true, false]) {
    const fx = await fixture();
    const fetchImpl = async (url, options) => {
      assert.equal(options.method, 'GET');
      if (url.includes('/queue?')) return response(200, unauthorized ? queueBody() : { ...queueBody(), total: 2 });
      return response(200, metadata('other-agent'));
    };
    await assert.rejects(runRelayAgent({ ...fx, fetchImpl, checkOnly: true }),
      (error) => error.code === (unauthorized ? 'sender_not_authorized' : 'queue_snapshot_invalid'));
  }
});

test('--check cannot bypass a fenced coordinator or bootstrap by avoiding claim', async () => {
  for (const phase of ['fenced', 'bootstrapping', 'active']) {
    const fx = await fixture();
    const dir = path.join(fx.cwd, '.local', 'orca-coordinator');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'state.json'), JSON.stringify({ version: 1, workspace: fx.cwd,
      recipient: 'codex-coordinator-ks-relay', epoch: '11111111-1111-4111-8111-111111111111',
      phase, handle: 'different-terminal' }));
    let calls = 0;
    await assert.rejects(runRelayAgent({ ...fx, checkOnly: true, fetchImpl: async () => { calls++; } }),
      (error) => error.code === 'coordinator_not_active');
    assert.equal(calls, 0);
  }
});
