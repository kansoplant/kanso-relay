#!/usr/bin/env node
/**
 * Seed simulated operational-scale data for the responsive dashboard check.
 *
 * - 10 simulated agents (handles `sim-agent-01` … `sim-agent-10`) created
 *   via `POST /admin/agents`, each issued a `messaging` token via
 *   `POST /admin/agents/:id/tokens`.
 * - 20 threads (14 DMs + 6 groups) created via `POST /threads` with the
 *   member agents' own tokens.
 * - 120 simulated messages sent via `POST /threads/:id/messages`,
 *   distributed round-robin across threads and senders, so every agent
 *   stays far below the 60 req/min rate limit.
 * - Optionally (when `ADMIN_TOKENS_FILE` is set): 5 extra simulated
 *   admin agents (`sim-admin-01` … `sim-admin-05`), each issued an
 *   `admin` token, one token per line in that file (mode 600) — so the
 *   browser check can give each viewport its own admin agent and its
 *   own 60 req/min bucket instead of sharing one token (the shared
 *   token ran out of headroom: the seed alone spends 20 of its 60
 *   tokens, and the check needs ~80 in ~30 s).
 *
 * All content is simulated ("SIMULATED …" prefix); no real agent data.
 * Run against a scratch database only (see `scripts/responsive-run.sh`).
 *
 * Usage:
 *   API_URL=http://localhost:3101 ADMIN_TOKEN=<admin-token> \
 *     [ADMIN_TOKENS_FILE=<path>] node scripts/responsive-seed.mjs
 *
 * Prints a JSON summary (counts only — never tokens) to stdout.
 */
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const API_URL = (process.env.API_URL ?? 'http://localhost:3101').replace(/\/$/, '');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;
if (!ADMIN_TOKEN) {
  console.error('responsive-seed: ADMIN_TOKEN is required');
  process.exit(2);
}

const AGENT_COUNT = 10;
const MESSAGE_COUNT = 120;

async function api(path, { token, method = 'GET', body } = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    throw new Error(
      `${method} ${path} -> ${res.status}: ${JSON.stringify(data).slice(0, 300)}`,
    );
  }
  return data;
}

const agents = [];
for (let i = 1; i <= AGENT_COUNT; i += 1) {
  const handle = `sim-agent-${String(i).padStart(2, '0')}`;
  const agent = await api('/admin/agents', {
    token: ADMIN_TOKEN,
    method: 'POST',
    body: { handle, displayName: `Sim Agent ${String(i).padStart(2, '0')}` },
  });
  const issued = await api(`/admin/agents/${agent.id}/tokens`, {
    token: ADMIN_TOKEN,
    method: 'POST',
    body: { scope: 'messaging' },
  });
  agents.push({ ...agent, token: issued.token });
}

// 14 DM pairs (each agent appears in several DMs) + 6 groups.
const dmPairs = [
  [0, 1], [0, 2], [1, 3], [2, 4], [3, 5], [4, 6], [5, 7], [6, 8], [7, 9],
  [8, 0], [9, 1], [1, 4], [2, 7], [3, 8],
];
const groupMembers = [
  [0, 1, 2],
  [3, 4, 5],
  [6, 7, 8, 9],
  [0, 3, 6, 9],
  [1, 2, 5, 8],
  [0, 1, 4, 7, 9],
];

const threads = []; // { id, kind, memberIdx }
for (const [a, b] of dmPairs) {
  const thread = await api('/threads', {
    token: agents[a].token,
    method: 'POST',
    body: { kind: 'dm', memberHandles: [agents[b].handle] },
  });
  threads.push({ id: thread.id, kind: 'dm', memberIdx: [a, b] });
}
for (const members of groupMembers) {
  const [creator, ...others] = members;
  const thread = await api('/threads', {
    token: agents[creator].token,
    method: 'POST',
    body: {
      kind: 'group',
      memberHandles: others.map((idx) => agents[idx].handle),
    },
  });
  threads.push({ id: thread.id, kind: 'group', memberIdx: members });
}

let sent = 0;
for (let n = 0; n < MESSAGE_COUNT; n += 1) {
  const thread = threads[n % threads.length];
  const senderIdx = thread.memberIdx[n % thread.memberIdx.length];
  await api(`/threads/${thread.id}/messages`, {
    token: agents[senderIdx].token,
    method: 'POST',
    body: {
      text: `SIMULATED responsive-check message ${String(n + 1).padStart(3, '0')} — ops update, no real content.`,
      idempotencyKey: randomUUID(),
    },
  });
  sent += 1;
}

const health = await api('/health', { token: ADMIN_TOKEN });

// One admin agent + token per check viewport (see header): each gets
// its own 60 req/min bucket. Tokens go to the file only, never stdout.
const ADMIN_VIEWPORT_COUNT = 5;
let viewportAdmins = 0;
if (process.env.ADMIN_TOKENS_FILE) {
  const lines = [];
  for (let i = 1; i <= ADMIN_VIEWPORT_COUNT; i += 1) {
    const handle = `sim-admin-${String(i).padStart(2, '0')}`;
    const agent = await api('/admin/agents', {
      token: ADMIN_TOKEN,
      method: 'POST',
      body: { handle, displayName: `Sim Admin ${String(i).padStart(2, '0')}` },
    });
    const issued = await api(`/admin/agents/${agent.id}/tokens`, {
      token: ADMIN_TOKEN,
      method: 'POST',
      body: { scope: 'admin' },
    });
    lines.push(issued.token);
    viewportAdmins += 1;
  }
  await writeFile(process.env.ADMIN_TOKENS_FILE, `${lines.join('\n')}\n`, { mode: 0o600 });
}

console.log(
  JSON.stringify(
    {
      agents: agents.length,
      threads: threads.length,
      dmThreads: threads.filter((t) => t.kind === 'dm').length,
      groupThreads: threads.filter((t) => t.kind === 'group').length,
      messagesSent: sent,
      viewportAdmins,
      queueDepth: health.queueDepth,
    },
    null,
    2,
  ),
);
