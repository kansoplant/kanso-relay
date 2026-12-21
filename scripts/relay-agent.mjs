#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_CONFIG = path.join('.local', 'relay-agent.local.json');
const DEFAULT_POLICY_CONFIG = path.join('config', 'relay-agent.json');
const RETRY_DELAYS_MS = [100, 250];
const TOKEN_PATTERN = /kr_[A-Za-z0-9_-]+/g;

export class RelayAgentError extends Error {
  constructor(message, { code = 'relay_agent_error', cause, retryable = false } = {}) {
    super(message, { cause });
    this.name = 'RelayAgentError';
    this.code = code;
    this.retryable = retryable;
  }
}

// Config discovery: explicit KANSO_RELAY_AGENT_CONFIG wins. Otherwise
// resolve the canonical workspace from Git metadata
// (`git rev-parse --git-common-dir`, whose parent is the canonical
// checkout) — never by searching worktrees for the one holding
// branch main, which breaks when the root checkout is on a feature
// branch (incident 2026-12-13).
export function canonicalWorkspaceFromCommonDir(commonDir, cwd) {
  const resolved = path.resolve(cwd, String(commonDir).trim());
  return path.basename(resolved) === '.git' ? path.dirname(resolved) : resolved;
}

export function resolveConfigPath({ env = process.env, cwd = process.cwd(), git = execFileSync } = {}) {
  if (env.KANSO_RELAY_AGENT_CONFIG) {
    return path.resolve(cwd, env.KANSO_RELAY_AGENT_CONFIG);
  }
  try {
    const output = git('git', ['rev-parse', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (String(output).trim()) {
      return path.join(
        canonicalWorkspaceFromCommonDir(output, cwd),
        DEFAULT_CONFIG,
      );
    }
  } catch {
    // Outside Git, the local candidate below remains deterministic.
  }
  return path.resolve(cwd, DEFAULT_CONFIG);
}

async function loadAllowedSenders({ configPath, env }) {
  const repoRoot = path.dirname(path.dirname(configPath));
  const policyPath = env.KANSO_RELAY_POLICY_CONFIG
    ? path.resolve(repoRoot, env.KANSO_RELAY_POLICY_CONFIG)
    : path.join(repoRoot, DEFAULT_POLICY_CONFIG);
  let policy;
  try {
    policy = JSON.parse(await readFile(policyPath, 'utf8'));
  } catch (error) {
    throw new RelayAgentError(`Cannot read Relay agent policy at ${policyPath}`, {
      code: 'policy_unavailable',
      cause: error,
    });
  }
  const allowedSenders = policy?.allowedSenders;
  if (!Array.isArray(allowedSenders) || allowedSenders.length === 0) {
    throw new RelayAgentError('Relay agent policy must define a non-empty allowedSenders array', {
      code: 'policy_invalid',
    });
  }
  const normalized = allowedSenders.map((sender) => String(sender).trim());
  if (
    normalized.some((sender) => !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(sender)) ||
    new Set(normalized).size !== normalized.length
  ) {
    throw new RelayAgentError('Relay agent allowedSenders contains an invalid or duplicate handle', {
      code: 'policy_invalid',
    });
  }
  return normalized;
}

async function loadConfiguration({ configPath, env }) {
  let config;
  try {
    config = JSON.parse(await readFile(configPath, 'utf8'));
  } catch (error) {
    throw new RelayAgentError(`Cannot read Relay agent config at ${configPath}`, {
      code: 'config_unavailable',
      cause: error,
    });
  }

  const relayUrl = String(config.relayUrl ?? '').trim().replace(/\/$/, '');
  const agentHandle = String(config.agentHandle ?? '').trim();
  const tokenVariable = String(config.tokenEnvironmentVariable ?? '').trim();
  if (!relayUrl || !agentHandle || !tokenVariable) {
    throw new RelayAgentError(
      'Relay config must define relayUrl, agentHandle, and tokenEnvironmentVariable',
      { code: 'config_invalid' },
    );
  }
  const url = new URL(relayUrl);
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback) {
    throw new RelayAgentError('Relay URL must use HTTPS (except loopback tests)', {
      code: 'config_invalid',
    });
  }

  let token = String(env[tokenVariable] ?? '').trim();
  if (!token && config.tokenFile) {
    const tokenPath = path.resolve(path.dirname(configPath), String(config.tokenFile));
    let document;
    try {
      document = await readFile(tokenPath, 'utf8');
    } catch (error) {
      throw new RelayAgentError('Cannot read configured Relay token file', {
        code: 'token_unavailable',
        cause: error,
      });
    }
    const matches = document.match(TOKEN_PATTERN) ?? [];
    if (matches.length !== 1) {
      throw new RelayAgentError(
        `Configured token file must contain exactly one Relay token (found ${matches.length})`,
        { code: 'token_invalid' },
      );
    }
    [token] = matches;
  }
  if (!token) {
    throw new RelayAgentError('Relay token is unavailable', { code: 'token_unavailable' });
  }
  const allowedSenders = await loadAllowedSenders({ configPath, env });
  return { relayUrl, agentHandle, token, allowedSenders };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestJson({ fetchImpl, relayUrl, token, method = 'GET', route, body, retry = false }) {
  const attempts = retry ? RETRY_DELAYS_MS.length + 1 : 1;
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetchImpl(`${relayUrl}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await response.text();
      let parsed;
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        throw new RelayAgentError(`Relay ${method} ${route} returned invalid JSON`, {
          code: 'relay_invalid_response',
        });
      }
      if (!response.ok) {
        const detail = String(parsed?.error?.message ?? parsed?.message ?? response.statusText)
          .replaceAll(token, '[redacted]')
          .slice(0, 300);
        const error = new RelayAgentError(
          `Relay ${method} ${route} failed (${response.status}): ${detail}`,
          { code: 'relay_request_failed', retryable: response.status >= 500 },
        );
        if (response.status < 500 || attempt + 1 >= attempts) throw error;
        lastError = error;
      } else {
        return parsed;
      }
    } catch (error) {
      lastError = error instanceof RelayAgentError
        ? error
        : new RelayAgentError(`Relay ${method} ${route} failed: network error`, {
            code: 'relay_unavailable',
            cause: error,
            retryable: true,
          });
      if (!lastError.retryable) throw lastError;
      if (attempt + 1 >= attempts) throw lastError;
    }
    await delay(RETRY_DELAYS_MS[attempt]);
  }
  throw lastError;
}

function requireAuthorizedMessage(message, expectedId, allowedSenders) {
  if (!message || message.id !== expectedId) {
    throw new RelayAgentError(`Relay metadata mismatch for message ${expectedId}`, {
      code: 'message_mismatch',
    });
  }
  if (!allowedSenders.includes(message.senderHandle)) {
    throw new RelayAgentError(
      `Sender ${message.senderHandle ?? 'unknown'} is outside the authorized Relay scope`,
      { code: 'sender_not_authorized' },
    );
  }
}

async function runRelayAgentInner({ env = process.env, cwd = process.cwd(), fetchImpl = globalThis.fetch, git = execFileSync, checkOnly = false } = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new RelayAgentError('This command requires Node.js 20 or newer', {
      code: 'runtime_unsupported',
    });
  }
  const configPath = resolveConfigPath({ env, cwd, git });
  const { relayUrl, agentHandle, token, allowedSenders } = await loadConfiguration({
    configPath,
    env,
  });
  const request = (options) => requestJson({ fetchImpl, relayUrl, token, ...options });

  const queue = await request({ route: '/queue?status=pending&limit=100', retry: true });
  const pending = Array.isArray(queue?.data) ? queue.data : [];
  const total = Number(queue?.total ?? pending.length);
  if (total === 0 && pending.length === 0) {
    return { status: 'idle', recipient: agentHandle, count: 0, messages: [], acked: [] };
  }
  if (!Number.isSafeInteger(total) || total !== pending.length || total < 1 || total > 100) {
    throw new RelayAgentError(
      `Pending queue snapshot is incomplete or invalid (total=${total}, returned=${pending.length})`,
      { code: 'queue_snapshot_invalid' },
    );
  }
  const entryIds = pending.map((entry) => entry?.id);
  const messageIds = pending.map((entry) => entry?.messageId);
  if (entryIds.some((id) => !id) || messageIds.some((id) => !id)) {
    throw new RelayAgentError('Pending queue contains an entry without an ID', {
      code: 'queue_snapshot_invalid',
    });
  }

  for (const messageId of messageIds) {
    const metadata = await request({
      route: `/messages/${encodeURIComponent(messageId)}`,
      retry: true,
    });
    requireAuthorizedMessage(metadata, messageId, allowedSenders);
  }

  if (checkOnly) {
    return { status: 'pending', recipient: agentHandle, count: pending.length,
      pending: pending.map((entry) => ({ entryId: entry.id, messageId: entry.messageId })),
      messages: [], acked: [] };
  }

  // Claim exactly once. Retrying an ambiguous mutation could take a second batch.
  const claim = await request({
    method: 'POST',
    route: '/queue/claim',
    body: { limit: pending.length },
    retry: false,
  });
  const claimedEntries = Array.isArray(claim?.entries) ? claim.entries : [];
  const claimedMessages = Array.isArray(claim?.messages) ? claim.messages : [];
  const claimedEntryIds = claimedEntries.map((entry) => entry?.id);
  const claimedMessageIds = claimedMessages.map((message) => message?.id);
  const sameIds =
    claimedEntryIds.length === entryIds.length &&
    claimedEntryIds.every((id) => entryIds.includes(id)) &&
    claimedMessageIds.length === messageIds.length &&
    claimedMessageIds.every((id) => messageIds.includes(id));
  if (!claim?.batchId || Number(claim?.count) !== pending.length || !sameIds) {
    throw new RelayAgentError(
      'Claimed batch differs from the authorized queue snapshot; nothing was ACKed',
      { code: 'claim_mismatch' },
    );
  }
  for (const message of claimedMessages) {
    requireAuthorizedMessage(message, message.id, allowedSenders);
    if (typeof message.text !== 'string') {
      throw new RelayAgentError(`Claimed message ${message.id} has no readable text`, {
        code: 'message_invalid',
      });
    }
  }

  // ACK is idempotent, so transient failures have a fixed retry bound.
  const ack = await request({
    method: 'POST',
    route: '/queue/ack',
    body: { batchId: claim.batchId, entryIds: claimedEntryIds },
    retry: true,
  });
  const acked = Array.isArray(ack?.acked) ? ack.acked : [];
  const missing = Array.isArray(ack?.missing) ? ack.missing : [];
  if (missing.length > 0 || acked.length !== claimedEntryIds.length ||
      !claimedEntryIds.every((id) => acked.includes(id))) {
    throw new RelayAgentError(
      `Relay ACK did not confirm the complete batch (acked=${acked.length}, missing=${missing.length})`,
      { code: 'ack_incomplete' },
    );
  }

  return {
    status: 'processed',
    recipient: agentHandle,
    batchId: claim.batchId,
    count: claimedMessages.length,
    messages: claimedMessages.map((message) => ({
      id: message.id,
      threadId: message.threadId,
      senderHandle: message.senderHandle,
      createdAt: message.createdAt,
      text: message.text,
    })),
    acked,
  };
}

export function resolveCoordinatorWorkspace({ cwd = process.cwd(), git = execFileSync } = {}) {
  try {
    const common = git('git', ['rev-parse', '--git-common-dir'], {
      cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return canonicalWorkspaceFromCommonDir(common, cwd);
  } catch { return path.resolve(cwd); }
}

export async function runRelayAgent(args = {}) {
  const env = args.env ?? process.env;
  const configPath = resolveConfigPath({ env, cwd: args.cwd, git: args.git });
  let config;
  try { config = JSON.parse(await readFile(configPath, 'utf8')); }
  catch { throw new RelayAgentError('Cannot read Relay agent config', { code: 'config_unavailable' }); }
  const { withCoordinatorMailbox } = await import('../apps/orca-wake/src/coordinator-store.mjs');
  return withCoordinatorMailbox({ workspace: resolveCoordinatorWorkspace(args),
    recipient: config.agentHandle, env }, () => runRelayAgentInner(args));
}

async function main() {
  try {
    const argv = process.argv.slice(2);
    if (argv.length > 1 || (argv.length === 1 && argv[0] !== '--check')) {
      throw new RelayAgentError('Usage: relay-agent.mjs [--check]', { code: 'invalid_arguments' });
    }
    const result = await runRelayAgent({ checkOnly: argv[0] === '--check' });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    const code = error instanceof RelayAgentError ? error.code : 'unexpected_error';
    const message = String(error?.message ?? error).slice(0, 500);
    process.stderr.write(`relay-agent: ${code}: ${message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
