#!/usr/bin/env node
// Production entrypoint for the Local Node Daemon (ADR-0041).
//
//   node src/entrypoint.mjs provision    --setup <file>
//   node src/entrypoint.mjs check-config --config <file>
//   node src/entrypoint.mjs preflight    --config <file>
//        [--evidence <file>] [--approve-outstanding-check-write]
//   node src/entrypoint.mjs status       --config <file>
//   node src/entrypoint.mjs run-once     --config <file>
//   node src/entrypoint.mjs run          --config <file>
//
// provision: machine setup only (plan v0.5 §7, provision/cli.mjs),
// no session spawn, no runtime config/journal, exit 0/2/3. With an
// ownedRuntime object, run/run-once stage setup -> owned launch ->
// registration -> journal/config commit -> preflight -> active
// (owned-runtime/command.mjs) over the retained connection; a
// committed config manifest path is consumed via its pointer.
// status: read-only scoped redacted delivery state (status/cli.mjs;
// never GET /queue), exit 0/2/3. On Windows with no injected native
// boundary, provision/owned/status resolve qualified inspector/
// protected-create/durability deps from config helper+ACL pins
// (launcher/windows-bootstrap.mjs), fail-closed; a manifest as
// --config still needs that boundary injected or the operator
// config's pins, never a peek at unverified committed bytes.
// Preflight read-only ending logs state
// read_only_outstanding_check_write_not_approved: expected, not
// PASS; PASS requires the approved outstanding-check write.
// preflight is capability-limited (no claim/submit/ACK/fence/CAS/
// recovery port), writes only evidence JSON, exits 0/2/3; the
// outstanding-check write happens at most once, only when
// --approve-outstanding-check-write names it. With a
// composition.launcher object, run/run-once build dependencies
// through the same production builder preflight uses; injected
// compositionDependencies remain the test seam.
// Default disabled makes no network call. shadow observes health +
// passive shadow-summary only (client allowlist enforces this).
// single_route composes the handler through the production factory
// (AC-03) from the versioned `composition` object: journal/state/
// anchor/registration, exact Codex binding, external Pool and
// native transport are explicit; missing/unqualified native or
// Pool refuses before any claim. Config version:1; secrets are
// env-var names only. Logs are metadata-only JSON lines: no
// secret, payload, URL or filesystem path is ever printed.
import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { RelayClient } from "./relay/client.mjs";
import { runOnce } from "./relay/single-route.mjs";
import { runShadowLoop } from "./relay/shadow-loop.mjs";
import {
  runSingleRouteLoop, runtimeFingerprint, singleRouteExitCode,
} from "./relay/single-route-loop.mjs";
import { createProductionComposition } from "./composition/production.mjs";
import { buildProductionDependencies } from "./launcher/builder.mjs";
import { runPreflight } from "./launcher/preflight.mjs";
import { acquireInstanceLock } from "./relay/instance-lock.mjs";
import { createLogger } from "./relay/log.mjs";
import { safeBlockerCode } from "./launcher/evidence.mjs";
import { runProvisionCommand } from "./provision/cli.mjs";
import { classifyPreflightOutcome } from "./provision/preflight-outcome.mjs";
import { runStatusCommand } from "./status/cli.mjs";
import { runOwnedCommand } from "./owned-runtime/command.mjs";
import {
  bootstrapOwnedDeps, bootstrapStatusDeps,
} from "./launcher/windows-bootstrap.mjs";

export { parseArgs, loadConfigFile }
  from "./owned-runtime/entrypoint-config.mjs";
import { parseArgs, loadConfigFile }
  from "./owned-runtime/entrypoint-config.mjs";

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
  launcherOverrides,
  sleepImpl,
  // provision/status seams: writeOutput receives the one JSON
  // result object those commands print; deps inject platform /
  // protector / journal reader in tests.
  writeOutput = (value) => process.stdout.write(`${JSON.stringify(value)}\n`),
  provisionDeps,
  statusDeps,
  ownedDeps,
} = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    log({
      event: "daemon_exit", state: "held",
      code: safeBlockerCode(e, "daemon_args_invalid"),
    });
    return ["preflight", "provision", "status"].includes(argv[0]) ? 3 : 1;
  }
  const { command, configPath } = parsed;
  if (command === "provision") {
    return runProvisionCommand({
      setupPath: parsed.setupPath, env, log, writeOutput,
      deps: provisionDeps ?? {},
      overrides: launcherOverrides ?? {},
    });
  }
  // ownedDeps carries the qualified native boundary so a
  // committed-config manifest loads through its guard on
  // Windows (bootstrap guard validated before consumption);
  // for an operator config the boundary is resolved from its
  // pins below and load() re-reads through the resolved deps.
  let effectiveOwnedDeps = ownedDeps ?? {};
  const load = () =>
    loadConfigFile(configPath, env, effectiveOwnedDeps);
  let cfg;
  try {
    cfg = load();
  } catch (e) {
    log({ event: "daemon_exit", state: "held", code: safeBlockerCode(e, "relay_config_invalid"), command: command.replace("-", "_") });
    return command === "preflight" || command === "status" ? 3 : 1;
  }
  const identity = {
    mode: cfg.mode, enabled: cfg.enabled, version: cfg.version,
    registrationId: cfg.registrationId, recipientAgentId: cfg.recipientAgentId,
    gatekeeperRunId: cfg.gatekeeper?.runId ?? null,
  };
  if (command === "check-config") {
    // An enabled single_route config without the composition
    // boundary can never run; say so at check time, not first claim.
    if (cfg.enabled && cfg.mode === "single_route" &&
        !cfg.composition && !cfg.ownedRuntime) {
      log({
        event: "daemon_exit", state: "held",
        code: "composition_config_missing", ...identity,
      });
      return 1;
    }
    log({
      event: "config_ok", state: cfg.enabled ? "enabled" : "disabled",
      launcher: Boolean(cfg.composition?.launcher), ...identity,
    });
    return 0;
  }
  if (command === "preflight") {
    // Preflight exit policy is exactly 0/2/3: config invalid is
    // 3 above, ready is 0, and every other failure — including
    // an unexpected internal throw — is 2 with a blocker list
    // through the real logger, never a silent exit 1.
    let result;
    try {
      result = await runPreflight({
        cfg, configPath, env, fetchImpl,
        approveOutstandingCheckWrite: parsed.approveOutstandingCheckWrite,
        evidencePath: parsed.evidencePath,
        overrides: launcherOverrides ?? {},
      });
    } catch {
      // Hard-coded reason only: an internal throw's raw code is
      // untrusted (shape-valid snake_case can still equal a
      // resolved secret) and no deny-list is available here to
      // clear it, so it never reaches the logger.
      log({
        event: "preflight", state: "blocked",
        code: "preflight_unavailable",
        blockers: ["preflight_unavailable"],
        exactRunReady: "not_evaluated",
        outstandingCheckCalled: false, ...identity,
      });
      return 2;
    }
    const { exitCode, evidence } = result;
    const outcome = classifyPreflightOutcome({
      evidence,
      approveOutstandingCheckWrite: parsed.approveOutstandingCheckWrite,
    });
    log({
      event: "preflight",
      state: outcome.pass
        ? "pre_fence_ready"
        : outcome.expectedReadOnly
          ? "read_only_outstanding_check_write_not_approved"
          : "blocked",
      blockers: evidence.blockers,
      exactRunReady: evidence.exactRunReady,
      outstandingCheckCalled: evidence.sideEffects.outstandingCheckCalled,
      ...identity,
    });
    return exitCode;
  }
  if (command === "status") {
    // Windows boundary from the launcher builder or the
    // ownedRuntime pins (windows-bootstrap.mjs); failure
    // degrades status with the blocker codes named.
    const boot = bootstrapStatusDeps({
      cfg, configPath, deps: { ...(statusDeps ?? {}) },
      env, fetchImpl, overrides: launcherOverrides ?? {},
    });
    const deps = { ...boot.deps,
      bootstrapBlockers: boot.blockers };
    return runStatusCommand({
      cfg, configPath, env, fetchImpl, log, writeOutput, identity, deps,
    });
  }
  if (!cfg.enabled || cfg.mode === "disabled") {
    log({ event: "daemon_exit", state: "disabled", ...identity });
    return 0;
  }
  if (cfg.mode === "single_route" && cfg.ownedRuntime) {
    // Empty production deps on Windows resolve from the
    // ownedRuntime helper/durability pins; any blocker holds
    // here, before staging, launch or claim.
    const boot = bootstrapOwnedDeps({
      cfg, deps: effectiveOwnedDeps, env,
      overrides: launcherOverrides ?? {},
    });
    if (boot.blockers.length > 0) {
      log({
        event: "daemon_exit", state: "held",
        code: boot.blockers[0], blockers: boot.blockers, ...identity,
      });
      return 1;
    }
    effectiveOwnedDeps = boot.deps;
    return runOwnedCommand({
      cfg, env, fetchImpl, log, identity, command,
      approveOutstandingCheckWrite: parsed.approveOutstandingCheckWrite,
      signal, sleepImpl, deps: effectiveOwnedDeps, loadConfig: load,
    });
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
    // With a launcher object and no injected test dependencies,
    // the shared production builder wires native/Pool/durability/
    // registration/credentials from config; any blocker holds
    // here, before the client exists and before any claim.
    let dependencies = compositionDependencies;
    let clientEnv = env;
    if (cfg.mode === "single_route" && cfg.composition?.launcher &&
        !compositionDependencies) {
      let built;
      try {
        built = buildProductionDependencies({
          cfg, configPath, capability: "run", env, fetchImpl,
          overrides: launcherOverrides ?? {},
        });
      } catch (e) {
        const code = safeBlockerCode(e, "builder_unavailable");
        log({
          event: "daemon_exit", state: "held", code,
          blockers: [code], ...identity,
        });
        return 1;
      }
      if (built.blockers.length > 0) {
        log({
          event: "daemon_exit", state: "held",
          code: built.blockers[0], blockers: built.blockers, ...identity,
        });
        return 1;
      }
      dependencies = built.dependencies;
      clientEnv = built.env;
    }
    const client = new RelayClient(cfg, {
      env: clientEnv, ...(fetchImpl ? { fetchImpl } : {}),
    });
    if (cfg.mode === "single_route") {
      // Compose the handler before any network call: a missing or
      // drifting composition boundary holds here, never claims.
      let composition;
      try {
        composition = createProductionComposition({
          cfg, client, configPath,
          dependencies,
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
    () => {
      // Last-resort boundary: one hard-coded blocker line, stable
      // exit (preflight stays inside its 0/2/3 policy), no raw
      // error code — shape-valid is not secret-safe.
      createLogger()({
        event: "daemon_exit", state: "held",
        code: "daemon_internal_error",
        blockers: ["daemon_internal_error"],
      });
      process.exitCode = ["preflight", "provision", "status"]
        .includes(process.argv[2]) ? 2 : 1;
    },
  );
}
