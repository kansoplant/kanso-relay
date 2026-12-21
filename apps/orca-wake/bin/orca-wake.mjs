#!/usr/bin/env node
// orca-wake CLI: probe | watch [--once] | precheck | diagnose
//
// Wake-only Relay/Orca bridge: never claims or ACKs. The token and
// message content are never printed or logged; output is queue
// metadata (entry/message IDs, timestamps) only.
//
// Exit codes: 0 = pending work / success, 3 = no work (probe/precheck
// skip), 1 = error. See README.md for configuration.

import { readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { probePending } from '../src/relay-probe.mjs';
import { createOrcaInbox } from '../src/orca-inbox.mjs';
import { createWakeRegistry } from '../src/state.mjs';
import { runTick, runPrecheck } from '../src/watcher.mjs';
import { createPoolClient } from '../src/pool-client.mjs';
import { createTerminalLauncher, validateLauncherBin } from '../src/terminal-launcher.mjs';
import { createSessionState } from '../src/session-state.mjs';
import { createCoordinatorHandoff } from '../src/coordinator-handoff.mjs';
import { createSessionSupervisor } from '../src/session-supervisor.mjs';
import { observeProcessIdentity } from '../src/process-identity.mjs';
import {
  parseWatcherRecord,
  createWatcherHealthSnapshot,
  createRestartLedger,
} from '../src/watcher-lifecycle.mjs';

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
  ORCA_TERMINAL_HANDLE     required for watch; supplied by the Orca-owned
                           controller terminal (never persist or hard-code it)
  WAKE_COOLDOWN_MS         default 300000
  WAKE_GRACE_MS            default 60000
  WAKE_POLL_MS             default 10000
  WAKE_STATE_PATH          default ~/.kanso-relay/orca-wake-state.json
  WAKE_STATE_TTL_MS        default 86400000

Pool auto-launch (ADR-0021, off unless explicitly enabled):
  AUTO_LAUNCH_ENABLED      default false; only "true"/"false" accepted
  KANSO_POOL_URL           default http://127.0.0.1:4273 (loopback)
  KANSO_POOL_TOKEN_FILE    file containing the Pool token (preferred)
  KANSO_POOL_TOKEN         Pool token (never printed)
  CODEX_TK_BIN             default codex-tk (trusted local launcher)
  POOL_LEASE_TTL_SECONDS   default 120, bounded 30..600
  AUTO_LAUNCH_MAX_ROTATIONS        default 3
  AUTO_LAUNCH_ROTATION_WINDOW_MS   default 900000
  AUTO_LAUNCH_EXCLUDE_PROFILES     comma-separated tkN profiles, default empty
  WAKE_SESSION_STATE_PATH  default ~/.kanso-relay/orca-wake-session.json
  ORCA_RECIPIENT_HANDLE    recipient handle routed to ORCA_WORKSPACE exactly
  ORCA_KNOWN_TERMINAL_HANDLE / ORCA_KNOWN_TERMINAL_PROFILE
                           operator-reconciled legacy terminal registration
  WAKE_PID_PATH            default ~/.kanso-relay/orca-wake.pid.json
  WAKE_HEARTBEAT_STALE_MS  default 120000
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

function parseBool(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  throw new ConfigError(`${name} must be exactly "true" or "false"`);
}

function parseBoundedInt(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(
      `${name} must be an integer between ${min} and ${max}`,
    );
  }
  return value;
}

function parseProfileList(env, name) {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return [];
  const profiles = raw.split(',').map((value) => value.trim());
  if (profiles.some((profile) => !/^tk[1-9][0-9]*$/.test(profile))) {
    throw new ConfigError(`${name} must be a comma-separated list of tkN profiles`);
  }
  return [...new Set(profiles)];
}

function loadPoolConfig(env) {
  const autoLaunchEnabled = parseBool(env, 'AUTO_LAUNCH_ENABLED', false);
  const poolUrl = (env.KANSO_POOL_URL || 'http://127.0.0.1:4273').replace(
    /\/+$/,
    '',
  );
  let parsedUrl;
  try {
    parsedUrl = new URL(poolUrl);
  } catch {
    throw new ConfigError('KANSO_POOL_URL is not a valid URL');
  }
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
  if (!loopbackHosts.has(parsedUrl.hostname)) {
    // Fail-closed: Pool holds account leases; never send its token to
    // a non-loopback endpoint from this adapter.
    throw new ConfigError('KANSO_POOL_URL must be a loopback URL');
  }
  let poolToken = null;
  if (env.KANSO_POOL_TOKEN_FILE) {
    try {
      poolToken = readFileSync(env.KANSO_POOL_TOKEN_FILE, 'utf8').trim() || null;
    } catch {
      throw new ConfigError(
        'KANSO_POOL_TOKEN_FILE is set but the file could not be read',
      );
    }
  }
  if (!poolToken) poolToken = env.KANSO_POOL_TOKEN?.trim() || null;
  const codexTkBin = env.CODEX_TK_BIN || 'codex-tk';
  try {
    validateLauncherBin(codexTkBin);
  } catch {
    throw new ConfigError('CODEX_TK_BIN is not a trusted launcher name/path');
  }
  const config = {
    autoLaunchEnabled,
    poolUrl,
    poolToken,
    codexTkBin,
    poolLeaseTtlSeconds: parseBoundedInt(env, 'POOL_LEASE_TTL_SECONDS', 120, 30, 600),
    autoLaunchMaxRotations: parseBoundedInt(env, 'AUTO_LAUNCH_MAX_ROTATIONS', 3, 1, 20),
    autoLaunchRotationWindowMs: parseMs(env, 'AUTO_LAUNCH_ROTATION_WINDOW_MS', 900_000),
    autoLaunchExcludeProfiles: parseProfileList(
      env,
      'AUTO_LAUNCH_EXCLUDE_PROFILES',
    ),
    sessionStatePath:
      env.WAKE_SESSION_STATE_PATH ||
      join(homedir(), '.kanso-relay', 'orca-wake-session.json'),
  };
  if (autoLaunchEnabled && !poolToken) {
    throw new ConfigError(
      'AUTO_LAUNCH_ENABLED=true requires KANSO_POOL_TOKEN_FILE or KANSO_POOL_TOKEN',
    );
  }
  return config;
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
    instanceName: env.WAKE_INSTANCE_NAME?.trim() || null,
    workspacePath: env.ORCA_WORKSPACE || null,
    agentSelector: env.ORCA_AGENT_SELECTOR || null,
    senderTerminalHandle: env.ORCA_TERMINAL_HANDLE?.trim() || null,
    recipientHandle: env.ORCA_RECIPIENT_HANDLE || null,
    knownTerminals:
      env.ORCA_KNOWN_TERMINAL_HANDLE && env.ORCA_KNOWN_TERMINAL_PROFILE
        ? { [env.ORCA_KNOWN_TERMINAL_HANDLE]: env.ORCA_KNOWN_TERMINAL_PROFILE }
        : {},
    pidPath:
      env.WAKE_PID_PATH ||
      join(homedir(), '.kanso-relay', 'orca-wake.pid.json'),
    heartbeatStaleMs: parseMs(env, 'WAKE_HEARTBEAT_STALE_MS', 120_000),
    cooldownMs: parseMs(env, 'WAKE_COOLDOWN_MS', 300_000),
    graceMs: parseMs(env, 'WAKE_GRACE_MS', 60_000),
    pollMs: parseMs(env, 'WAKE_POLL_MS', 10_000),
    statePath:
      env.WAKE_STATE_PATH ||
      join(homedir(), '.kanso-relay', 'orca-wake-state.json'),
    stateTtlMs: parseMs(env, 'WAKE_STATE_TTL_MS', 86_400_000),
    pool: loadPoolConfig(env),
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

function requireRecipientHandle(config) {
  if (!config.recipientHandle) {
    throw new ConfigError(
      'Missing ORCA_RECIPIENT_HANDLE. Exact recipient routing is ' +
        'mandatory; the adapter fails closed without it.',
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

function requireSenderContext(config) {
  if (!/^term_[A-Za-z0-9_-]+$/.test(config.senderTerminalHandle ?? '')) {
    throw new ConfigError(
      'Missing or invalid ORCA_TERMINAL_HANDLE. Run watch inside an Orca-owned ' +
        'controller terminal; a headless service or Scheduled Task cannot ' +
        'send Orca orchestration mail.',
    );
  }
}

// Defence in depth: strip the token from anything headed to a stream,
// even though probe/inbox errors are specified never to contain it.
function scrub(config, text) {
  let out = String(text);
  if (config.token) out = out.split(config.token).join('[redacted]');
  if (config.pool?.poolToken) {
    out = out.split(config.pool.poolToken).join('[redacted]');
  }
  return out;
}

function makeSupervisor(config, inbox, log, getWatcherHealthSnapshot) {
  const poolConfig = config.pool;
  const sessionState = createSessionState({
    statePath: poolConfig.sessionStatePath,
  });
  const launcher = createTerminalLauncher({ orcaBin: config.orcaBin,
    workspacePath: config.workspacePath, codexTkBin: poolConfig.codexTkBin });
  return createSessionSupervisor({
    inbox,
    handoff: createCoordinatorHandoff({ workspace: config.workspacePath,
      recipient: config.recipientHandle, inbox, launcher, log }),
    pool: poolConfig.autoLaunchEnabled
      ? createPoolClient({
          baseUrl: poolConfig.poolUrl,
          token: poolConfig.poolToken,
        })
      : null,
    // Launcher doubles as terminal-status surface for the mandatory
    // health gate, so it exists even with auto-launch off (launch
    // itself stays gated by autoLaunchEnabled in the supervisor).
    launcher,
    sessionState,
    autoLaunchEnabled: poolConfig.autoLaunchEnabled,
    ttlSeconds: poolConfig.poolLeaseTtlSeconds,
    maxRotations: poolConfig.autoLaunchMaxRotations,
    rotationWindowMs: poolConfig.autoLaunchRotationWindowMs,
    initialExcludedProfiles: poolConfig.autoLaunchExcludeProfiles,
    recipientHandle: config.recipientHandle,
    workspacePath: config.workspacePath,
    knownTerminals: config.knownTerminals,
    getWatcherHealthSnapshot,
    log,
  });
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

function readWatcherRecord(config) {
  try {
    return parseWatcherRecord(readFileSync(config.pidPath, 'utf8'));
  } catch {
    return null;
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function watcherHealth(config, {
  observedProcessIdentity = null,
} = {}) {
  const record = readWatcherRecord(config);
  const independentProcessIdentity = observedProcessIdentity ?? (
    record ? observeProcessIdentity(record.pid) : null
  );
  const input = {
    record,
    processAlive: record ? processAlive(record.pid) : false,
    heartbeatStaleMs: config.heartbeatStaleMs,
    expectedWorkspacePath: config.workspacePath,
    expectedRecipientHandle: config.recipientHandle,
    expectedInstanceName: config.instanceName,
    observedProcessIdentity: independentProcessIdentity,
  };
  const liveness = createWatcherHealthSnapshot(input);
  return {
    ...liveness,
    // Pure recommendation for the supervising service/Scheduled Task.
    // This CLI neither restarts nor records a restart: both require an
    // actual authorized restart outside precheck/diagnose observation.
    restartPolicy: createRestartLedger({
      recordRestart: (at) => createSessionState({ statePath: config.pool.sessionStatePath }).recordRestart(at),
      restartsInWindow: (w, at) => createSessionState({ statePath: config.pool.sessionStatePath }).restartsInWindow(w, at),
    }).decide({
      liveness,
      record,
      expectedWorkspacePath: config.workspacePath,
      expectedRecipientHandle: config.recipientHandle,
      expectedInstanceName: config.instanceName,
      observedProcessIdentity: independentProcessIdentity,
    }),
  };
}

function writeWatcherRecord(config, startedAt, processIdentity) {
  mkdirSync(dirname(config.pidPath), { recursive: true });
  writeFileSync(
    config.pidPath,
    JSON.stringify({
      pid: process.pid,
      startedAt,
      heartbeatAt: Date.now(),
      workspacePath: config.workspacePath,
      recipientHandle: config.recipientHandle,
      instanceName: config.instanceName,
      processIdentity,
    }),
  );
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
    watcherHealth: watcherHealth(config),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result.exitCode;
}

async function cmdWatch(config, { once }) {
  // Check sender identity before reading Relay/Pool secrets, acquiring a
  // Pool lease, or opening a terminal. Orca intentionally rejects mail from
  // a headless process with no terminal-owned mailbox.
  requireSenderContext(config);
  requireToken(config);
  requireWorkspace(config);
  requireRecipientHandle(config);
  const registry = createWakeRegistry({
    statePath: config.statePath,
    ttlMs: config.stateTtlMs,
  });
  registry.prune();
  const probe = makeProbe(config);
  const inbox = makeInbox(config);
  const log = (entry) =>
    process.stdout.write(`${JSON.stringify(entry)}\n`);
  // Watcher lifecycle: a leftover PID file is not proof of life.
  // Refuse a duplicate live watcher; clean up a stale PID record.
  const priorRecord = readWatcherRecord(config);
  const priorHealth = watcherHealth(config);
  if (
    priorRecord?.pid !== process.pid &&
    priorRecord != null &&
    processAlive(priorRecord.pid)
  ) {
    if (priorHealth.alive) {
      throw new ConfigError('Another orca-wake watcher is already running');
    }
    throw new ConfigError(
      'Watcher PID belongs to a live process with unverified identity; ' +
      'operator reconciliation is required',
    );
  }
  if (priorHealth.cleanupStalePid) {
    log({ event: 'watcher-stale-pid-cleaned', code: priorHealth.code });
    rmSync(config.pidPath, { force: true });
  }
  const watcherStartedAt = Date.now();
  const watcherProcessIdentity = observeProcessIdentity(process.pid);
  if (!watcherProcessIdentity) {
    throw new ConfigError('Unable to observe watcher process identity');
  }
  writeWatcherRecord(config, watcherStartedAt, watcherProcessIdentity);
  // Re-observe OS process-start identity on every delivery gate. The
  // value is never reconstructed from the PID record or reduced to a
  // PID-only equality check.
  const getWatcherHealthSnapshot = () => watcherHealth(config);
  const supervisor = makeSupervisor(
    config,
    inbox,
    log,
    getWatcherHealthSnapshot,
  );

  const tick = async () => {
    const result = await runTick({
      probe,
      inbox,
      registry,
      cooldownMs: config.cooldownMs,
      log,
      ensureTarget: (args) => supervisor.ensureWakeTarget(args),
    });
    writeWatcherRecord(config, watcherStartedAt, watcherProcessIdentity);
    log({ event: 'tick', ...result });
    return result;
  };

  if (once) {
    try {
      await tick(); // probe error propagates -> exit 1 in main
    } finally {
      await supervisor.shutdown();
      // --once must not leave a PID record behind: a leftover record
      // reads as a (stale) watcher and blocks/confuses later runs.
      if (readWatcherRecord(config)?.pid === process.pid) {
        rmSync(config.pidPath, { force: true });
      }
    }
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
    // Graceful shutdown releases the active Pool lease
    // (adapter_shutdown); a crash leaves it to TTL + reconcile.
    await supervisor.shutdown();
    if (readWatcherRecord(config)?.pid === process.pid) {
      rmSync(config.pidPath, { force: true });
    }
  }
  log({ event: 'watch-stopped' });
  return 0;
}

async function cmdDiagnose(config) {
  const report = {
    config: {
      relayUrl: config.relayUrl,
      instanceName: config.instanceName,
      tokenPresent: Boolean(config.token),
      orcaBin: config.orcaBin,
      workspaceConfigured: Boolean(config.workspacePath),
      agentSelectorConfigured: Boolean(config.agentSelector),
      senderContextPresent: Boolean(config.senderTerminalHandle),
      cooldownMs: config.cooldownMs,
      graceMs: config.graceMs,
      pollMs: config.pollMs,
      statePath: config.statePath,
      stateTtlMs: config.stateTtlMs,
    },
    relay: { ok: false },
    orca: { ok: false },
    watcher: watcherHealth(config),
    recipientHandle: config.recipientHandle,
    pool: {
      autoLaunchEnabled: config.pool.autoLaunchEnabled,
      poolUrl: config.pool.poolUrl,
      // Diagnose reports presence only, never the token value.
      poolTokenPresent: Boolean(config.pool.poolToken),
      codexTkBin: config.pool.codexTkBin,
      leaseTtlSeconds: config.pool.poolLeaseTtlSeconds,
      maxRotations: config.pool.autoLaunchMaxRotations,
      rotationWindowMs: config.pool.autoLaunchRotationWindowMs,
      excludedProfiles: config.pool.autoLaunchExcludeProfiles,
    },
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

  if (config.pool.autoLaunchEnabled) {
    if (!config.pool.poolToken) {
      report.pool.ok = false;
      report.pool.error = 'missing Pool token';
    } else {
      try {
        const health = await createPoolClient({
          baseUrl: config.pool.poolUrl,
          token: config.pool.poolToken,
        }).health();
        report.pool.ok = health.ok;
        report.pool.schemaVersion = health.schemaVersion;
      } catch (err) {
        report.pool.ok = false;
        report.pool.code =
          err && typeof err === 'object' ? (err.code ?? null) : null;
      }
    }
  }

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  const poolOk = !config.pool.autoLaunchEnabled || report.pool.ok === true;
  return report.relay.ok && report.orca.ok && poolOk ? 0 : 1;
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
