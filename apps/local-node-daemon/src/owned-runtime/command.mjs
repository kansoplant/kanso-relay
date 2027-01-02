// Entrypoint command handler for the owned-runtime staged
// path: stage (setup -> launch -> registration -> finalize ->
// preflight -> active), then run-once or the serial run loop
// over composition.runOnce, retiring the owned session on
// exit. Logs are metadata-only codes; a stage failure holds
// with its stable code and claims nothing.
//
// Operator stop/drift controls (PR #133 finding 3), mirroring
// runSingleRouteLoop: the runtime fingerprint is pinned from
// the validated ORIGINAL config before staging, and the
// operator config is re-read and compared BEFORE staging,
// after staging (before the first claim) and before every
// loop iteration. enabled:false / mode:disabled is a clean
// stop (checked before the fingerprint, so an operator can
// always stop); any other drift — identity/route/policy/
// credential reference/config — holds `identity_changed` and
// claims nothing further. The one legitimate change is the
// daemon's own final-config commit during staging: a re-read
// matching exactly the staged final config re-pins once.
// A held runOnce (reconciliation) stops the loop.
//
// Close/settlement (finding 11): runtime.close() result is
// never discarded. A negative release/quiesce/exit verdict or
// a close exception retries settlement a bounded number of
// times, then propagates held/nonzero with the resumable
// ownership receipt the wiring persisted — never exit 0 while
// settlement is unresolved.
import { createOwnedRuntime } from "./wiring.mjs";
import { safeBlockerCode } from "../launcher/evidence.mjs";
import {
  runtimeFingerprint, singleRouteExitCode,
} from "../relay/single-route-loop.mjs";

const MAX_CLOSE_ATTEMPTS = 3;

function defaultSleep(ms, signal) {
  return new Promise((resolveSleep) => {
    if (signal?.aborted) { resolveSleep(); return; }
    const timer = setTimeout(resolveSleep, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolveSleep();
    }, { once: true });
  });
}

export async function runOwnedCommand({
  cfg, env, fetchImpl, log, identity, command,
  approveOutstandingCheckWrite = false,
  signal, sleepImpl, deps = {}, loadConfig = null,
  configPath = null,
}) {
  const sleep = sleepImpl ?? defaultSleep;
  const createRuntime = deps.createRuntime ?? createOwnedRuntime;
  const runtime = createRuntime({ cfg, env, fetchImpl,
    deps: { ...deps, loadConfig, configPath } });
  let pinned;
  let pinnedWithoutGroups;
  const fingerprintWithoutGroups = (value) => {
    const clone = structuredClone(value);
    if (clone.ownedRuntime) delete clone.ownedRuntime.accountGroups;
    return runtimeFingerprint(clone);
  };
  try {
    pinned = runtimeFingerprint(cfg);
    pinnedWithoutGroups = fingerprintWithoutGroups(cfg);
  } catch (err) {
    const code = safeBlockerCode(err, "runtime_fingerprint_invalid");
    log({ event: "daemon_exit", state: "held", code,
      blockers: [code], ...identity });
    return 1;
  }
  let ownCommitFingerprint = null;

  // Re-read + validate the operator config against the pin.
  // Returns {action: "proceed"|"disabled"|"held", code?, cfg?}.
  function checkOperatorConfig() {
    if (typeof loadConfig !== "function") {
      return { action: "held", code: "operator_config_unavailable" };
    }
    let current;
    try {
      current = loadConfig();
    } catch (err) {
      // mode:disabled beside a stale enabled:true is operator
      // stop intent, not a config error to hold on.
      if (err?.code === "relay_config_mode_disabled_but_enabled") {
        return { action: "disabled", code: "mode_disabled" };
      }
      return { action: "held",
        code: safeBlockerCode(err, "relay_config_invalid") };
    }
    if (!current.enabled || current.mode === "disabled") {
      return { action: "disabled", code: "operator_disabled" };
    }
    if (current.mode !== "single_route" || !current.ownedRuntime) {
      return { action: "held", code: "mode_changed" };
    }
    let fingerprint;
    try {
      fingerprint = runtimeFingerprint(current);
    } catch (err) {
      return { action: "held",
        code: safeBlockerCode(err, "runtime_fingerprint_invalid") };
    }
    if (fingerprint === pinned) return { action: "proceed", cfg: current };
    // Account-groups-only revision (CLI disable/enable):
    // proceed so the runtime consumes it at the ownership
    // boundary and fences/retires (P1-5), instead of only
    // holding identity_changed between iterations.
    try {
      if (fingerprintWithoutGroups(current) ===
          pinnedWithoutGroups) {
        return { action: "proceed", cfg: current };
      }
    } catch { /* fall through to identity_changed */ }
    if (ownCommitFingerprint && fingerprint === ownCommitFingerprint) {
      // The daemon's own final-config commit during staging,
      // consumed through the manifest: re-pin once, then any
      // further change is operator drift again.
      pinned = fingerprint;
      ownCommitFingerprint = null;
      return { action: "proceed", cfg: current };
    }
    return { action: "held", code: "identity_changed" };
  }

  async function closeRuntime(reason) {
    const attempts = Math.max(1,
      Math.min(deps.closeAttempts ?? MAX_CLOSE_ATTEMPTS, 5));
    let last = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const result = await runtime.close(reason);
        if (!result || result.ok !== false) {
          return { ok: true, attempts: attempt };
        }
        last = result;
      } catch (err) {
        last = { ok: false,
          code: safeBlockerCode(err, "owned_close_failed") };
      }
      if (attempt < attempts) {
        await sleep(deps.closeRetryDelayMs ?? 250, signal);
      }
    }
    return { ok: false, attempts, code: last?.code ??
      "settlement_unresolved", state: last?.state ?? null,
      receipt: last?.receipt ?? null };
  }

  async function runStaged() {
    let exitCode = 1;
    const preStage = checkOperatorConfig();
    if (preStage.action !== "proceed") {
      log({ event: "daemon_exit",
        state: preStage.action === "disabled" ? "disabled" : "held",
        code: preStage.code, observations: 0, ...identity });
      exitCode = preStage.action === "disabled" ? 0 : 1;
      return exitCode;
    }
    let staged;
    try {
      staged = await runtime.stage({ approveOutstandingCheckWrite });
    } catch (err) {
      const code = safeBlockerCode(err, "owned_runtime_unavailable");
      log({ event: "daemon_exit", state: "held", code,
        blockers: [code], ...identity });
      exitCode = 1;
      return exitCode;
    }
    if (staged.finalConfig) {
      try {
        ownCommitFingerprint = runtimeFingerprint(staged.finalConfig);
      } catch { ownCommitFingerprint = null; }
    }
    log({
      event: "owned_runtime_active", state: "active",
      launchId: staged.status.launchId,
      registrationId: staged.status.registration?.registrationId,
      configRevision: staged.finalized?.configRevision,
      ...identity,
    });
    if (command === "run-once") {
      const check = checkOperatorConfig();
      if (check.action !== "proceed") {
        log({ event: "daemon_exit",
          state: check.action === "disabled" ? "disabled" : "held",
          code: check.code, observations: 0, ...identity });
        exitCode = check.action === "disabled" ? 0 : 1;
        return exitCode;
      }
      const started = Date.now();
      let result;
      try { result = await runtime.runOnce(); }
      catch (err) {
        result = { state: "held",
          code: safeBlockerCode(err, "relay_unavailable") };
      }
      log({ event: "run_once", state: result.state, code: result.code,
        entryId: result.entryId, latencyMs: Date.now() - started,
        ...identity });
      exitCode = singleRouteExitCode(result);
      return exitCode;
    }
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    if (!signal) {
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    }
    const effectiveSignal = signal ?? controller.signal;
    let observations = 0;
    try {
      while (!effectiveSignal.aborted) {
        const check = checkOperatorConfig();
        if (check.action !== "proceed") {
          log({ event: "daemon_exit",
            state: check.action === "disabled" ? "disabled" : "held",
            code: check.code, observations, ...identity });
          exitCode = check.action === "disabled" ? 0 : 1;
          return exitCode;
        }
        let result;
        try { result = await runtime.runOnce(); }
        catch (err) {
          result = { state: "held",
            code: safeBlockerCode(err, "relay_unavailable") };
        }
        observations += 1;
        log({ event: "run_once", state: result.state,
          code: result.code, entryId: result.entryId, ...identity });
        if (result.state === "held" &&
            result.code !== "owned_runtime_not_active") {
          // A held binding (in_doubt, lease loss, guard) stops
          // the loop for reconciliation; never claim past it.
          log({ event: "daemon_exit", state: "held",
            code: result.code, observations, ...identity });
          exitCode = 1;
          return exitCode;
        }
        if (!effectiveSignal.aborted) {
          await sleep(deps.pollIntervalMs ??
            check.cfg.shadow.intervalMs, effectiveSignal);
        }
      }
      log({ event: "daemon_exit", state: "stopped",
        code: "signal", observations, ...identity });
      exitCode = 0;
      return exitCode;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
  }

  let exitCode = 1;
  try {
    exitCode = await runStaged();
  } finally {
    const closed = await closeRuntime(
      command === "run-once" ? "run_once" : "retire");
    if (!closed.ok) {
      log({ event: "daemon_exit", state: "held",
        code: closed.code ?? "settlement_unresolved",
        settlementState: closed.state,
        closeAttempts: closed.attempts,
        launchId: closed.receipt?.launchId,
        blockers: [closed.code ?? "settlement_unresolved"],
        ...identity });
      exitCode = 1;
    }
  }
  return exitCode;
}
