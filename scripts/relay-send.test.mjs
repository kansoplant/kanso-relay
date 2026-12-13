import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { runRelaySend } from './relay-send.mjs';

const TOKEN = ['kr', 'outbound', 'test'].join('_');
const KEY = '550e8400-e29b-41d4-a716-446655440000';
const THREAD_ID = 'thread-hanah';

async function fixture({ recipients = ['muse-hanah'] } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'relay-send-'));
  await mkdir(path.join(root, '.local'), { recursive: true });
  await mkdir(path.join(root, 'config'), { recursive: true });
  await mkdir(path.join(root, 'secrets'), { recursive: true });
  await writeFile(path.join(root, 'secrets', 'token.md'), TOKEN, 'utf8');
  await writeFile(path.join(root, '.local', 'relay-agent.local.json'), JSON.stringify({
    relayUrl: 'http://127.0.0.1:43123',
    agentHandle: 'codex-coordinator-ks-relay',
    tokenEnvironmentVariable: 'KANSO_RELAY_TOKEN',
    tokenFile: '../secrets/token.md',
  }));
  await writeFile(path.join(root, 'config', 'relay-agent.json'), JSON.stringify({
    allowedSenders: ['muse-hanah'],
    allowedRecipients: recipients,
  }));
  return {
    cwd: root,
    env: { KANSO_RELAY_AGENT_CONFIG: path.join(root, '.local', 'relay-agent.local.json') },
  };
}

function response(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function thread(members = ['codex-coordinator-ks-relay', 'muse-hanah']) {
  return {
    id: THREAD_ID,
    kind: 'dm',
    members: members.map((agentHandle, index) => ({ id: `member-${index}`, agentHandle })),
  };
}

function successfulFetch({ duplicate = false, members } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    assert.equal(options.headers.Authorization, `Bearer ${TOKEN}`);
    if (url.includes('/threads?')) return response(200, { data: [thread(members)], total: 1 });
    if (url.endsWith(`/threads/${THREAD_ID}`)) return response(200, thread(members));
    if (url.endsWith(`/threads/${THREAD_ID}/messages`)) {
      return response(duplicate ? 200 : 201, {
        messageId: 'message-1',
        threadId: THREAD_ID,
        status: 'queued',
        duplicate,
      });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  return { fetchImpl, calls };
}

test('sends to the verified allowlisted recipient and reports the transport receipt', async () => {
  const fx = await fixture();
  const stub = successfulFetch();
  const result = await runRelaySend({
    ...fx,
    recipient: 'muse-hanah',
    text: 'handoff',
    idempotencyKey: KEY,
    fetchImpl: stub.fetchImpl,
  });
  assert.deepEqual(result, {
    transport: 'KANSO Relay',
    recipient: 'muse-hanah',
    messageId: 'message-1',
    threadId: THREAD_ID,
    status: 'queued',
    duplicate: false,
  });
  assert.equal(JSON.stringify(result).includes(TOKEN), false);
  assert.equal(JSON.stringify(process.argv).includes(TOKEN), false);
});

test('blocks a recipient outside the repo allowlist before any network call', async () => {
  const fx = await fixture();
  let calls = 0;
  await assert.rejects(
    runRelaySend({ ...fx, recipient: 'other-agent', text: 'x', idempotencyKey: KEY, fetchImpl: async () => { calls += 1; } }),
    (error) => error.code === 'recipient_not_authorized',
  );
  assert.equal(calls, 0);
});

test('blocks a DM whose members do not contain the requested recipient', async () => {
  const fx = await fixture();
  const stub = successfulFetch({ members: ['codex-coordinator-ks-relay', 'other-agent'] });
  await assert.rejects(
    runRelaySend({ ...fx, recipient: 'muse-hanah', text: 'x', idempotencyKey: KEY, fetchImpl: stub.fetchImpl }),
    (error) => error.code === 'thread_not_verified',
  );
  assert.equal(stub.calls.length, 1);
});

test('same idempotency key reports duplicate without creating another logical message', async () => {
  const fx = await fixture();
  const first = successfulFetch();
  const second = successfulFetch({ duplicate: true });
  const one = await runRelaySend({ ...fx, recipient: 'muse-hanah', text: 'same', idempotencyKey: KEY, fetchImpl: first.fetchImpl });
  const two = await runRelaySend({ ...fx, recipient: 'muse-hanah', text: 'same', idempotencyKey: KEY, fetchImpl: second.fetchImpl });
  assert.equal(one.messageId, two.messageId);
  assert.equal(two.duplicate, true);
});

test('Relay send error fails closed with no retry and no Orca fallback', async () => {
  const fx = await fixture();
  const stub = successfulFetch();
  let posts = 0;
  const fetchImpl = async (url, options) => {
    if (url.endsWith('/messages')) {
      posts += 1;
      return response(503, { message: `unavailable ${TOKEN}` });
    }
    return stub.fetchImpl(url, options);
  };
  await assert.rejects(
    runRelaySend({ ...fx, recipient: 'muse-hanah', text: 'x', idempotencyKey: KEY, fetchImpl }),
    (error) => error.code === 'relay_request_failed' && !error.message.includes(TOKEN),
  );
  assert.equal(posts, 1);
  const source = await readFile(new URL('./relay-send.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /orchestration send|from ['"]node:child_process['"]/);
});
