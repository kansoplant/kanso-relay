#!/usr/bin/env node
// Production entrypoint for the Local Node Daemon (ADR-0041).
//
//   node src/entrypoint.mjs check-config --config <file>
//   node src/entrypoint.mjs run-once     --config <file>
//   node src/entrypoint.mjs run          --config <file>
//
// Default mode is disabled and disabled makes no network call.
// shadow observes health + the passive shadow-summary only (client
// allowlist enforces this even if the config is wrong). single_route
// composes the real handler through the production composition
// factory (AC-03) from the versioned `composition` config object:
// journal/state/anchor/registration, exact expected Codex binding,
// external Pool authority and native transport are explicit
// dependencies, and missing/unqualified native or Pool refuses
// before any claim. Live stays disabled unless the operator
// explicitly enables single_route with a composition object.
// Config files must carry version:1; secrets are env-var names only.
// Logs are metadata-only JSON lines (see relay/log.mjs): no secret,
// payload, URL or filesystem path is ever printed.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { validateRelayConfig } from "./relay/config.mjs";
import { RelayClient } from "./relay/client.mjs";
import { runOnce } from "./relay/single-route.mjs";
import { runShadowLoop } from "./relay/shadow-loop.mjs";
import {
  runSingleRouteLoop, runtimeFingerprint, singleRouteExitCode,
} from "./relay/single-route-loop.mjs";
import { createProductionComposition } from "./composition/production.mjs";
import { acquireInstanceLock } from "./relay/instance-lock.mjs";
import { createLogger } from "./relay/log.mjs";

const COMMANDS = new Set(["check-config", "run-once", "run"]);

function fail(code) { const e = new Error(code); e.code = code; throw e; }

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.has(command)) fail("daemon_command_invalid");
  let configPath = null;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === "--config" && rest[i + 1]) { configPath = rest[i + 1]; i += 1; }
    else fail("daemon_args_invalid");
  }
  if (!configPath) fail("daemon_config_path_missing");
  return { command, configPath };
}

export function loadConfigFile(configPath, env = process.env) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    fail("daemon_config_unreadable");
  }
  // The production config surface is versioned explicitly; the
  // in-code default exists only for legacy unit-test callers.
  if (!raw || typeof raw !== "object" || raw.version !== 1) {
    fail("relay_config_version_unsupported");
  }
  if (raw.mode === undefined) fail("relay_config_mode_missing");
  return validateRelayConfig(raw, env);
}

function stateDirFor(cfg, configPath) {
  const base = dirname(resolve(configPath));
  if (!cfg.stateDir) return base;
  return isAbsolute(cfg.stateDir) ? cfg.stateDir : resolve(base, cfg.stateDir);
}

export async function main(argv, {
  env = process.env,
  fetchImpl,
  log = createLogger(),
  signal,
  // Dependency-injection seam for tests / Gate 3 artifacts:
  // {nativeTransport, poolAuthority, durabilityBinding, now, ...}.
  // Production defaults fail closed (native/Pool unavailable).
  compositionDependencies,
  sleepImpl,
} = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    log({ event: "daemon_exit", state: "held", code: e.code });
    return 1;
  }
  const { command, configPath } = parsed;
  const load = () => loadConfigFile(configPath, env);
  let cfg;
  try {
    cfg = load();
  } catch (e) {
    log({ event: "daemon_exit", state: "held", code: e.code ?? "relay_config_invalid", command: command.replace("-", "_") });
    return 1;
  }
  const identity = {
    mode: cfg.mode, enabled: cfg.enabled, version: cfg.version,
    registrationId: cfg.registrationId, recipientAgentId: cfg.recipientAgentId,
    gatekeeperRunId: cfg.gatekeeper?.runId ?? null,
  };
  if (command === "check-config") {
    // An enabled single_route config without the composition
    // boundary can never run; say so at check time, not first claim.
    if (cfg.enabled && cfg.mode === "single_route" && !cfg.composition) {
      log({
        event: "daemon_exit", state: "held",
        code: "composition_config_missing", ...identity,
      });
      return 1;
    }
    log({ event: "config_ok", state: cfg.enabled ? "enabled" : "disabled", ...identity });
    return 0;
  }
  if (!cfg.enabled || cfg.mode === "disabled") {
    log({ event: "daemon_exit", state: "disabled", ...identity });
    return 0;
  }
  let lock;
  try {
    lock = acquireInstanceLock(cfg, stateDirFor(cfg, configPath));
  } catch (e) {
    log({ event: "daemon_exit", state: "held", code: e.code ?? "daemon_lock_unavailable", ...identity });
    return 1;
  }
  try {
    // Pin the runtime fingerprint from the validated original cfg
    // BEFORE the client/composition are built from it (AC-03-R1):
    // the run loop compares every config re-read, including the
    // first, against this pin and never rebinds in-process.
    const pinnedRuntimeFingerprint = cfg.mode === "single_route"
      ? runtimeFingerprint(cfg) : null;
    const client = new RelayClient(cfg, {
      env, ...(fetchImpl ? { fetchImpl } : {}),
    });
    if (cfg.mode === "single_route") {
      // Compose the handler before any network call: a missing or
      // drifting composition boundary holds here, never claims.
      let composition;
      try {
        composition = createProductionComposition({
          cfg, client, configPath,
          dependencies: compositionDependencies,
        });
      } catch (e) {
        log({
          event: "daemon_exit", state: "held",
          code: e?.code ?? "composition_config_missing", ...identity,
        });
        return 1;
      }
      try {
        if (command === "run-once") {
          const started = Date.now();
          let result;
          try {
            result = await composition.runOnce();
          } catch (e) {
            result = { state: "held", code: e?.code ?? "relay_unavailable" };
          }
          log({
            event: "run_once", state: result.state, code: result.code,
            entryId: result.entryId,
            latencyMs: Date.now() - started, ...identity,
          });
          return singleRouteExitCode(result);
        }
        const controller = new AbortController();
        const onSignal = () => controller.abort();
        if (!signal) {
          process.once("SIGINT", onSignal);
          process.once("SIGTERM", onSignal);
        }
        try {
          const result = await runSingleRouteLoop({
            loadConfig: load, composition, pinnedRuntimeFingerprint, log,
            signal: signal ?? controller.signal,
            ...(sleepImpl ? { sleep: sleepImpl } : {}),
          });
          log({
            event: "daemon_exit", state: result.state, code: result.code,
            observations: result.observations, ...identity,
          });
          return result.state === "held" ? 1 : 0;
        } finally {
          process.removeListener("SIGINT", onSignal);
          process.removeListener("SIGTERM", onSignal);
        }
      } finally {
        composition.close();
      }
    }
    if (command === "run-once") {
      const started = Date.now();
      let result;
      try {
        result = await runOnce({ cfg, client });
      } catch (e) {
        result = { state: "held", code: e?.code ?? "relay_unavailable" };
      }
      log({
        event: "run_once", state: result.state, code: result.code,
        pending: result.pendingObserved, claimed: result.claimedObserved,
        deadLetter: result.deadLetterObserved, entryId: result.entryId,
        latencyMs: Date.now() - started, ...identity,
      });
      return ["shadow_ok", "idle", "acked", "disabled"].includes(result.state) ? 0 : 1;
    }
    // run + shadow: re-reads config every iteration; SIGINT/SIGTERM
    // stop at the next safe boundary (current observation finishes).
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    if (!signal) {
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    }
    try {
      const result = await runShadowLoop({
        loadConfig: load, env, fetchImpl, log,
        signal: signal ?? controller.signal,
      });
      log({ event: "daemon_exit", state: result.state, code: result.code, observations: result.observations, ...identity });
      return result.state === "held" ? 1 : 0;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
  } finally {
    lock.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    () => { process.exitCode = 1; },
  );
}
