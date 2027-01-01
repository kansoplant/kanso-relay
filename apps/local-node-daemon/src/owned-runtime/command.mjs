// Entrypoint command handler for the owned-runtime staged
// path: stage (setup -> launch -> registration -> finalize ->
// preflight -> active), then run-once or the serial run loop
// over composition.runOnce, retiring the owned session on
// exit. Logs are metadata-only codes; a stage failure holds
// with its stable code and claims nothing.
import { createOwnedRuntime } from "./wiring.mjs";
import { safeBlockerCode } from "../launcher/evidence.mjs";
import { singleRouteExitCode }
  from "../relay/single-route-loop.mjs";

export async function runOwnedCommand({
  cfg, env, fetchImpl, log, identity, command,
  approveOutstandingCheckWrite = false,
  signal, sleepImpl, deps = {},
}) {
  const runtime = createOwnedRuntime({ cfg, env, fetchImpl, deps });
  try {
    let staged;
    try {
      staged = await runtime.stage({ approveOutstandingCheckWrite });
    } catch (err) {
      const code = safeBlockerCode(err, "owned_runtime_unavailable");
      log({ event: "daemon_exit", state: "held", code,
        blockers: [code], ...identity });
      return 1;
    }
    log({
      event: "owned_runtime_active", state: "active",
      launchId: staged.status.launchId,
      registrationId: staged.status.registration?.registrationId,
      configRevision: staged.finalized?.configRevision,
      ...identity,
    });
    if (command === "run-once") {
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
      return singleRouteExitCode(result);
    }
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    if (!signal) {
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    }
    const effectiveSignal = signal ?? controller.signal;
    const sleep = sleepImpl ?? ((ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)));
    let observations = 0;
    try {
      while (!effectiveSignal.aborted) {
        const result = await runtime.runOnce();
        observations += 1;
        if (result.state === "held" &&
            result.code !== "owned_runtime_not_active") {
          // A held binding (in_doubt, lease loss, guard) stops
          // the loop for reconciliation; never claim past it.
          log({ event: "daemon_exit", state: "held",
            code: result.code, observations, ...identity });
          return 1;
        }
        if (!effectiveSignal.aborted) {
          await sleep(deps.pollIntervalMs ?? 5000);
        }
      }
      log({ event: "daemon_exit", state: "stopped",
        code: "signal", observations, ...identity });
      return 0;
    } finally {
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
    }
  } finally {
    await runtime.close(command === "run-once" ? "run_once" : "retire")
      .catch(() => {});
  }
}
