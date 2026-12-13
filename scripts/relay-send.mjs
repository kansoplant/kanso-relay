#!/usr/bin/env node

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { RelayAgentError, resolveConfigPath } from './relay-agent.mjs';

const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{1,63}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN_PATTERN = /kr_[A-Za-z0-9_-]+/g;

async function loadContext({ env, cwd, git }) {
  const configPath = resolveConfigPath({ env, cwd, git });
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const relayUrl = String(config.relayUrl ?? '').trim().replace(/\/$/, '');
  const agentHandle = String(config.agentHandle ?? '').trim();
  const tokenVariable = String(config.tokenEnvironmentVariable ?? '').trim();
  const policyPath = env.KANSO_RELAY_POLICY_CONFIG
    ? path.resolve(path.dirname(path.dirname(configPath)), env.KANSO_RELAY_POLICY_CONFIG)
    : path.resolve(path.dirname(path.dirname(configPath)), 'config', 'relay-agent.json');
  const policy = JSON.parse(await readFile(policyPath, 'utf8'));
  const allowedRecipients = policy?.allowedRecipients;
  if (!relayUrl || !agentHandle || !tokenVariable) {
    throw new RelayAgentError('Relay agent config is incomplete', { code: 'config_invalid' });
  }
  if (!Array.isArray(allowedRecipients) || allowedRecipients.length === 0 ||
      allowedRecipients.some((value) => !HANDLE_PATTERN.test(String(value))) ||
      new Set(allowedRecipients).size !== allowedRecipients.length) {
    throw new RelayAgentError('Relay policy must define valid unique allowedRecipients', {
      code: 'policy_invalid',
    });
  }
  let token = String(env[tokenVariable] ?? '').trim();
  if (!token && config.tokenFile) {
    const document = await readFile(
      path.resolve(path.dirname(configPath), String(config.tokenFile)),
      'utf8',
    );
    const matches = document.match(TOKEN_PATTERN) ?? [];
    if (matches.length !== 1) {
      throw new RelayAgentError('Configured token file must contain exactly one Relay token', {
        code: 'token_invalid',
      });
    }
    [token] = matches;
  }
  if (!token) throw new RelayAgentError('Relay token is unavailable', { code: 'token_unavailable' });
  return { relayUrl, agentHandle, token, allowedRecipients };
}

async function request(fetchImpl, context, route, options = {}) {
  let response;
  try {
    response = await fetchImpl(`${context.relayUrl}${route}`, {
      method: options.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${context.token}`,
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new RelayAgentError('Relay request failed: network error', {
      code: 'relay_unavailable',
      cause: error,
    });
  }
  const text = await response.text();
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    throw new RelayAgentError('Relay returned invalid JSON', { code: 'relay_invalid_response' });
  }
  if (!response.ok) {
    const detail = String(body?.error?.message ?? body?.message ?? response.statusText)
      .replaceAll(context.token, '[redacted]')
      .slice(0, 300);
    throw new RelayAgentError(`Relay request failed (${response.status}): ${detail}`, {
      code: 'relay_request_failed',
    });
  }
  return body;
}

function memberHandles(thread) {
  return Array.isArray(thread?.members)
    ? thread.members.map((member) => member?.agentHandle).filter(Boolean)
    : [];
}

export async function runRelaySend({
  recipient,
  text,
  idempotencyKey = randomUUID(),
  env = process.env,
  cwd = process.cwd(),
  fetchImpl = globalThis.fetch,
  git,
} = {}) {
  const context = await loadContext({ env, cwd, git });
  if (!context.allowedRecipients.includes(recipient)) {
    throw new RelayAgentError(`Recipient ${recipient ?? 'unknown'} is outside the outbound allowlist`, {
      code: 'recipient_not_authorized',
    });
  }
  if (typeof text !== 'string' || text.trim() === '') {
    throw new RelayAgentError('Outbound Relay text must not be empty', { code: 'text_invalid' });
  }
  if (!UUID_PATTERN.test(idempotencyKey)) {
    throw new RelayAgentError('idempotencyKey must be a UUID v4', { code: 'idempotency_invalid' });
  }

  const threads = await request(fetchImpl, context, '/threads?kind=dm&limit=100&offset=0');
  const rows = Array.isArray(threads?.data) ? threads.data : [];
  if (Number(threads?.total ?? rows.length) !== rows.length) {
    throw new RelayAgentError('DM thread list is incomplete; refusing to guess a route', {
      code: 'thread_list_incomplete',
    });
  }
  const matches = rows.filter((thread) => {
    const handles = memberHandles(thread);
    return thread?.kind === 'dm' && handles.length === 2 &&
      handles.includes(context.agentHandle) && handles.includes(recipient);
  });
  if (matches.length !== 1) {
    throw new RelayAgentError(
      `Expected exactly one verified DM with ${recipient}; found ${matches.length}`,
      { code: 'thread_not_verified' },
    );
  }
  const thread = await request(
    fetchImpl,
    context,
    `/threads/${encodeURIComponent(matches[0].id)}`,
  );
  const handles = memberHandles(thread);
  if (thread?.kind !== 'dm' || handles.length !== 2 ||
      !handles.includes(context.agentHandle) || !handles.includes(recipient)) {
    throw new RelayAgentError('Resolved thread membership does not match the recipient', {
      code: 'thread_not_verified',
    });
  }

  const sent = await request(
    fetchImpl,
    context,
    `/threads/${encodeURIComponent(thread.id)}/messages`,
    { method: 'POST', body: { text, idempotencyKey } },
  );
  return {
    transport: 'KANSO Relay',
    recipient,
    messageId: sent.messageId,
    threadId: sent.threadId,
    status: sent.status,
    duplicate: Boolean(sent.duplicate),
  };
}

function parseArgs(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!['--recipient', '--text-file', '--idempotency-key'].includes(flag) || !value) {
      throw new RelayAgentError(
        'Usage: node scripts/relay-send.mjs --recipient HANDLE --text-file PATH [--idempotency-key UUID]',
        { code: 'usage_error' },
      );
    }
    values[flag] = value;
  }
  return values;
}

async function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    const text = await readFile(path.resolve(args['--text-file']), 'utf8');
    const result = await runRelaySend({
      recipient: args['--recipient'],
      text,
      idempotencyKey: args['--idempotency-key'] ?? randomUUID(),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    const code = error instanceof RelayAgentError ? error.code : 'unexpected_error';
    process.stderr.write(`relay-send: ${code}: ${String(error?.message ?? error).slice(0, 500)}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
