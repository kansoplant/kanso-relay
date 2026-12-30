// single_route `run` loop (AC-03): the composed handler runs one
// attempt at a time (concurrency 1 is enforced inside the
// composition), config is re-read every iteration, and
// SIGINT/SIGTERM stop at the next safe boundary — a claimed attempt
// always finishes its journal ordering before the loop exits.
// Held/deferred results (native_unavailable, pool_unavailable,
// busy, quota) never claim and never spin: the loop waits the
// configured interval between iterations.
//
// Runtime pinning (AC-03-R1): the entrypoint derives an immutable
// fingerprint from the validated ORIGINAL config used to construct
// the Relay client and composition, before either is built, and
// passes only that fingerprint to this loop. Every re-read —
// including the first, so a change between composition creation
// and loop start cannot become the pin — is compared against it
// BEFORE runOnce. The fingerprint covers the whole validated
// config: identity/route, baseUrl, token env-var references,
// timeout, stateDir, shadow scope/thresholds and the complete
// composition object (paths, registration, expected/local binding
// incl. thread/home/workspace/model/policy, provider session,
// node, Pool/native/durability declarations). The only
// live-editable controls are disabling the daemon (enabled:false
// or mode:disabled, handled before the comparison so an operator
// can always stop) and shadow.intervalMs (the loop wait). Any
// other drift stops held `identity_changed`; the composition is
// never rebuilt or rebound in-process, so a potentially admitted
// attempt can never continue on a replaced session/config. The
// fingerprint is a SHA-256 of canonical JSON: paths and token
// references are compared without being logged or retained.
import { createHash } from "node:crypto";

const OK_STATES = new Set(["acked", "idle", "settled", "deferred", "disabled"]);
const FINGERPRINT = /^[0-9a-f]{64}$/;

export function singleRouteExitCode(result) {
  return OK_STATES.has(result?.state) ? 0 : 1;
}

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

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort()
        .filter((key) => value[key] !== undefined)
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

/**
 * Immutable runtime fingerprint of a validated relay config.
 * Everything is pinned except the live-editable loop interval;
 * disabling is handled by the loop before comparison, so
 * `enabled`/`mode` stay pinned here. Throws
 * `runtime_fingerprint_invalid` for a non-config argument rather
 * than fingerprinting something the composition was not built
 * from.
 */
export function runtimeFingerprint(cfg) {
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg) ||
      !cfg.shadow || typeof cfg.shadow !== "object") {
    const e = new TypeError("runtime_fingerprint_invalid");
    e.code = "runtime_fingerprint_invalid";
    throw e;
  }
  const { intervalMs: _liveEditableInterval, ...pinnedShadow } = cfg.shadow;
  const pinned = { ...cfg, shadow: pinnedShadow };
  return createHash("sha256")
    .update(JSON.stringify(canonical(pinned)))
    .digest("hex");
}

/**
 * ctx: {loadConfig, composition, pinnedRuntimeFingerprint, log,
 * signal, sleep}. The pin is required: without the fingerprint of
 * the original config the loop cannot prove a re-read still names
 * the composition it holds, so it holds before any runOnce.
 * Returns {state, code?, observations} like the shadow loop.
 */
export async function runSingleRouteLoop({
  loadConfig, composition, pinnedRuntimeFingerprint,
  log = () => {}, signal, sleep = defaultSleep,
}) {
  let observations = 0;
  if (!FINGERPRINT.test(pinnedRuntimeFingerprint ?? "")) {
    return { state: "held", code: "runtime_fingerprint_missing", observations };
  }
  for (;;) {
    if (signal?.aborted) {
      return { state: "stopped", code: "signal", observations };
    }
    let cfg;
    try {
      cfg = loadConfig();
    } catch (e) {
      return { state: "held", code: e?.code ?? "relay_config_invalid", observations };
    }
    if (!cfg.enabled || cfg.mode === "disabled") {
      return { state: "disabled", observations };
    }
    if (cfg.mode !== "single_route") {
      return { state: "held", code: "mode_changed", observations };
    }
    let fingerprint;
    try {
      fingerprint = runtimeFingerprint(cfg);
    } catch (e) {
      return { state: "held", code: e?.code ?? "runtime_fingerprint_invalid", observations };
    }
    if (fingerprint !== pinnedRuntimeFingerprint) {
      return { state: "held", code: "identity_changed", observations };
    }
    let result;
    try {
      result = await composition.runOnce();
    } catch (e) {
      result = { state: "held", code: e?.code ?? "relay_unavailable" };
    }
    observations += 1;
    log({
      event: "run_once", state: result.state, code: result.code,
      entryId: result.entryId, mode: "single_route",
      registrationId: cfg.registrationId,
      recipientAgentId: cfg.recipientAgentId,
      gatekeeperRunId: cfg.gatekeeper?.runId ?? null,
    });
    // One-claim gatekeeper (plan v3 §1): once the budget is spent
    // (acked/settled/ack_unknown, or any gatekeeper hold other
    // than a pre-claim ingress hold that may resume) the loop
    // stops instead of iterating into the fence. Ingress holds
    // are pre-claim and may resume until the deadline; deferred
    // (readiness) likewise. Deadline/budget/unknown/pin holds and
    // every post-claim state are terminal for this run ID.
    if (cfg.gatekeeper) {
      const terminalCodes = new Set([
        "gatekeeper_budget_consumed", "gatekeeper_claim_outcome_unknown",
        "gatekeeper_deadline_exceeded", "gatekeeper_pin_mismatch",
        "gatekeeper_claim_idle", "gatekeeper_binding_mismatch",
        "gatekeeper_state_corrupt", "gatekeeper_missing",
        "relay_outcome_unknown",
      ]);
      const terminal = ["acked", "settled", "ack_unknown"]
        .includes(result.state) || terminalCodes.has(result.code);
      if (terminal) {
        return {
          state: result.state === "acked" || result.state === "settled"
            ? "stopped" : "held",
          code: result.code ?? result.state,
          observations,
        };
      }
    }
    if (signal?.aborted) {
      return { state: "stopped", code: "signal", observations };
    }
    await sleep(cfg.shadow.intervalMs, signal);
  }
}
