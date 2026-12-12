#!/usr/bin/env node
// orca-wake CLI: probe | watch [--once] | precheck | diagnose
//
// Wake-only adapter between KANSO Relay (source of truth) and an
// Orca-managed agent. Nothing here claims or ACKs. The token and
// message content are never printed or logged; output is queue
// metadata (entry/message IDs, timestamps) only.
//
// Exit codes: 0 = pending work / success, 3 = no work (probe/precheck
// skip), 1 = error. See README.md for configuration.

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { probePending } from '../src/relay-probe.mjs';
import { createOrcaInbox } from '../src/orca-inbox.mjs';
import { createWakeRegistry } from '../src/state.mjs';
import { runTick, runPrecheck } from '../src/watcher.mjs';

const USAGE = `Usage: orca-wake <command>

Commands:
  probe           Print pending-entry metadata as JSON.
                  Exit 0 = pending work, 3 = none, 1 = error.
  watch [--once]  Poll Relay and wake Orca once per entry per cooldown.
                  --once runs a single tick (exit 0, or 1 on probe error).
  precheck        Fallback-automation precheck. Exit 0 = wake a session,
                  3 = skip (no work / within grace), 1 = probe error.
  diagnose        Check config, Relay probe, and Orca target resolution.
                  Exit 0 only if every part is OK.

Configuration (environment):
  KANSO_RELAY_URL          default https://relay.cucmamxoi.com
  KANSO_RELAY_TOKEN        Relay agent token (never printed)
  KANSO_RELAY_TOKEN_FILE   file containing the token (alternative)
  ORCA_BIN                 default "orca.exe" on Windows, "orca" elsewhere
  ORCA_WORKSPACE           workspace path the Orca agent must match exactly
  ORCA_AGENT_SELECTOR      optional agent selector within the workspace
  WAKE_COOLDOWN_MS         default 300000
  WAKE_GRACE_MS            default 60000
  WAKE_POLL_MS             default 10000
  WAKE_STATE_PATH          default ~/.kanso-relay/orca-wake-state.json
  WAKE_STATE_TTL_MS        default 86400000
`;

class ConfigError extends Error {}

function parseMs(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new ConfigError(
      `${name} must be a non-negative number of milliseconds (got "${raw}")`,
    );
  }
  return value;
}

function loadConfig(env = process.env) {
  let token = env.KANSO_RELAY_TOKEN?.trim() || null;
  if (!token && env.KANSO_RELAY_TOKEN_FILE) {
    try {
      token = readFileSync(env.KANSO_RELAY_TOKEN_FILE, 'utf8').trim() || null;
    } catch {
      throw new ConfigError(
        'KANSO_RELAY_TOKEN_FILE is set but the file could not be read',
      );
    }
  }
  return {
    relayUrl: (env.KANSO_RELAY_URL || 'https://relay.cucmamxoi.com').replace(
      /\/+$/,
      '',
    ),
    token,
    // Orca's Windows .cmd shim refuses orchestration send because cmd.exe
    // cannot pass a message body safely. Prefer the native executable.
    orcaBin: env.ORCA_BIN || (process.platform === 'win32' ? 'orca.exe' : 'orca'),
    workspacePath: env.ORCA_WORKSPACE || null,
    agentSelector: env.ORCA_AGENT_SELECTOR || null,
    cooldownMs: parseMs(env, 'WAKE_COOLDOWN_MS', 300_000),
    graceMs: parseMs(env, 'WAKE_GRACE_MS', 60_000),
    pollMs: parseMs(env, 'WAKE_POLL_MS', 10_000),
    statePath:
      env.WAKE_STATE_PATH ||
      join(homedir(), '.kanso-relay', 'orca-wake-state.json'),
    stateTtlMs: parseMs(env, 'WAKE_STATE_TTL_MS', 86_400_000),
  };
}

function requireToken(config) {
  if (!config.token) {
    throw new ConfigError(
      'Missing Relay token. Set KANSO_RELAY_TOKEN, or ' +
        'KANSO_RELAY_TOKEN_FILE pointing at a file containing the token.',
    );
  }
}

function requireWorkspace(config) {
  if (!config.workspacePath) {
    throw new ConfigError(
      'Missing ORCA_WORKSPACE. Set it to the exact workspace path of ' +
        'the Orca-managed agent; the adapter never guesses a workspace.',
    );
  }
}

// Defence in depth: strip the token from anything headed to a stream,
// even though probe/inbox errors are specified never to contain it.
function scrub(config, text) {
  if (!config.token) return text;
  return String(text).split(config.token).join('[redacted]');
}

function errorLine(config, err) {
  const message = err instanceof Error ? err.message : String(err);
  return `error: ${scrub(config, message)}`;
}

function makeProbe(config) {
  return () =>
    probePending({ relayUrl: config.relayUrl, token: config.token });
}

function makeInbox(config) {
  return createOrcaInbox({
    orcaBin: config.orcaBin,
    workspacePath: config.workspacePath,
    agentSelector: config.agentSelector ?? undefined,
  });
}

// Whitelist: print metadata fields only, whatever the probe returned.
function publicEntry(entry) {
  const out = {};
  for (const field of [
    'entryId',
    'messageId',
    'recipientHandle',
    'pendingSince',
    'attemptCount',
  ]) {
    if (entry[field] !== undefined) out[field] = entry[field];
  }
  return out;
}

async function cmdProbe(config) {
  requireToken(config);
  const { entries } = await makeProbe(config)();
  const list = Array.isArray(entries) ? entries : [];
  process.stdout.write(
    `${JSON.stringify({ entries: list.map(publicEntry) })}\n`,
  );
  return list.length > 0 ? 0 : 3;
}

async function cmdPrecheck(config) {
  requireToken(config);
  const result = await runPrecheck({
    probe: makeProbe(config),
    graceMs: config.graceMs,
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result.exitCode;
}

async function cmdWatch(config, { once }) {
  requireToken(config);
  requireWorkspace(config);
  const registry = createWakeRegistry({
    statePath: config.statePath,
    ttlMs: config.stateTtlMs,
  });
  registry.prune();
  const probe = makeProbe(config);
  const inbox = makeInbox(config);
  const log = (entry) =>
    process.stdout.write(`${JSON.stringify(entry)}\n`);

  const tick = async () => {
    const result = await runTick({
      probe,
      inbox,
      registry,
      cooldownMs: config.cooldownMs,
      log,
    });
    log({ event: 'tick', ...result });
    return result;
  };

  if (once) {
    await tick(); // probe error propagates -> exit 1 in main
    return 0;
  }

  let stopped = false;
  let wakeSleep = () => {};
  const stop = () => {
    stopped = true;
    wakeSleep();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    while (!stopped) {
      try {
        await tick();
      } catch (err) {
        // Keep watching through transient Relay outages; the fallback
        // layer covers entries that stay pending. Metadata only.
        log({
          event: 'probe-error',
          code: err && typeof err === 'object' ? (err.code ?? null) : null,
        });
      }
      if (stopped) break;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, config.pollMs);
        wakeSleep = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  log({ event: 'watch-stopped' });
  return 0;
}

async function cmdDiagnose(config) {
  const report = {
    config: {
      relayUrl: config.relayUrl,
      tokenPresent: Boolean(config.token),
      orcaBin: config.orcaBin,
      workspaceConfigured: Boolean(config.workspacePath),
      agentSelectorConfigured: Boolean(config.agentSelector),
      cooldownMs: config.cooldownMs,
      graceMs: config.graceMs,
      pollMs: config.pollMs,
      statePath: config.statePath,
      stateTtlMs: config.stateTtlMs,
    },
    relay: { ok: false },
    orca: { ok: false },
  };

  if (!config.token) {
    report.relay = {
      ok: false,
      error:
        'missing token: set KANSO_RELAY_TOKEN or KANSO_RELAY_TOKEN_FILE',
    };
  } else {
    try {
      const { entries } = await makeProbe(config)();
      report.relay = {
        ok: true,
        pendingCount: Array.isArray(entries) ? entries.length : 0,
      };
    } catch (err) {
      report.relay = {
        ok: false,
        code: err && typeof err === 'object' ? (err.code ?? null) : null,
        error: scrub(
          config,
          err instanceof Error ? err.message : String(err),
        ),
      };
    }
  }

  if (!config.workspacePath) {
    report.orca = {
      ok: false,
      error: 'missing ORCA_WORKSPACE: set the exact workspace path',
    };
  } else {
    try {
      const target = await makeInbox(config).resolveTarget();
      // resolveTarget's return shape is part of the UNVERIFIED Orca
      // surface; surface only a handle string if one is present.
      const handle =
        typeof target === 'string'
          ? target
          : typeof target?.handle === 'string'
            ? target.handle
            : null;
      report.orca = handle ? { ok: true, handle } : { ok: true };
    } catch (err) {
      report.orca = {
        ok: false,
        error: scrub(
          config,
          err instanceof Error ? err.message : String(err),
        ),
      };
    }
  }

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.relay.ok && report.orca.ok ? 0 : 1;
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === '--help' || command === '-h' || command === 'help') {
    process.stdout.write(USAGE);
    return 0;
  }
  const known = ['probe', 'watch', 'precheck', 'diagnose'];
  if (!known.includes(command)) {
    process.stderr.write(USAGE);
    return 1;
  }
  const once = rest.includes('--once');
  const unknown = rest.filter((arg) => arg !== '--once');
  if (unknown.length > 0 || (once && command !== 'watch')) {
    process.stderr.write(`error: unexpected argument(s): ${rest.join(' ')}\n`);
    process.stderr.write(USAGE);
    return 1;
  }

  let config;
  try {
    config = loadConfig();
  } catch (err) {
    process.stderr.write(
      `error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return 1;
  }

  try {
    switch (command) {
      case 'probe':
        return await cmdProbe(config);
      case 'precheck':
        return await cmdPrecheck(config);
      case 'watch':
        return await cmdWatch(config, { once });
      case 'diagnose':
        return await cmdDiagnose(config);
      default:
        return 1;
    }
  } catch (err) {
    process.stderr.write(`${errorLine(config, err)}\n`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
