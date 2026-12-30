// Shadow observation loop (ADR-0041): one observation at a time,
// config re-read before every iteration, bounded backoff and a
// numeric consecutive-error limit from config. Turning the config
// off (enabled:false or mode:disabled) or switching mode stops the
// loop at the next safe boundary — never mid-observation, and a
// mode switch never turns this loop into a claiming runner. An
// abort signal likewise finishes the current observation, then
// stops; it does not kill an in-flight request.
import { RelayClient } from "./client.mjs";
import { runOnce } from "./single-route.mjs";

export function shadowDelayMs(shadow, consecutiveErrors, random = Math.random) {
  const base = consecutiveErrors === 0
    ? shadow.intervalMs
    : Math.min(shadow.maxBackoffMs, shadow.intervalMs * 2 ** (consecutiveErrors - 1));
  return base + Math.floor(random() * (shadow.jitterMs + 1));
}

function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", done);
      resolve();
    }
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

/**
 * loadConfig() returns a validated cfg (throws with .code on a bad
 * config). observe(cfg) is injectable for tests; the default builds
 * a fresh allowlisted RelayClient per iteration from the re-read
 * config, so a config edit can never widen a live client's mode.
 */
export async function runShadowLoop({
  loadConfig,
  env = process.env,
  fetchImpl,
  observe,
  sleep = abortableSleep,
  signal,
  log = () => {},
  random = Math.random,
  nowMs = Date.now,
} = {}) {
  const doObserve = observe ?? ((cfg) => runOnce({
    cfg,
    client: new RelayClient(cfg, { env, ...(fetchImpl ? { fetchImpl } : {}) }),
    nowMs: nowMs(),
  }));
  let consecutiveErrors = 0;
  let observations = 0;
  let pinned = null; // recipient/registration/baseUrl of first iteration
  for (;;) {
    if (signal?.aborted) return { state: "stopped", code: "signal", observations };
    let cfg;
    try {
      cfg = loadConfig();
    } catch (e) {
      log({ event: "shadow_stop", state: "held", code: e?.code ?? "relay_config_invalid", observations });
      return { state: "held", code: e?.code ?? "relay_config_invalid", observations };
    }
    if (!cfg.enabled || cfg.mode === "disabled") {
      log({ event: "shadow_stop", state: "disabled", mode: cfg.mode, observations });
      return { state: "disabled", observations };
    }
    if (cfg.mode !== "shadow") {
      log({ event: "shadow_stop", state: "held", code: "mode_changed", mode: cfg.mode, observations });
      return { state: "held", code: "mode_changed", observations };
    }
    const identity = `${cfg.recipientAgentId}|${cfg.registrationId ?? ""}|${cfg.baseUrl}`;
    if (pinned === null) pinned = identity;
    else if (identity !== pinned) {
      // Identity is not a live-editable knob: stop, never observe a
      // different recipient/registration under the old lock.
      log({ event: "shadow_stop", state: "held", code: "identity_changed", observations });
      return { state: "held", code: "identity_changed", observations };
    }
    const started = nowMs();
    let result;
    try {
      result = await doObserve(cfg);
    } catch (e) {
      result = { state: "held", code: e?.code ?? "relay_unavailable" };
    }
    observations += 1;
    const latencyMs = Math.max(0, nowMs() - started);
    if (result.state === "shadow_ok") {
      consecutiveErrors = 0;
      log({
        event: "shadow_observation", state: "shadow_ok", mode: "shadow",
        registrationId: cfg.registrationId, recipientAgentId: cfg.recipientAgentId,
        pending: result.pendingObserved, claimed: result.claimedObserved,
        deadLetter: result.deadLetterObserved, latencyMs, observations,
      });
    } else {
      consecutiveErrors += 1;
      log({
        event: "shadow_observation", state: result.state ?? "held",
        code: result.code ?? "shadow_observation_failed", mode: "shadow",
        registrationId: cfg.registrationId, recipientAgentId: cfg.recipientAgentId,
        latencyMs, consecutiveErrors, observations,
      });
      if (consecutiveErrors >= cfg.shadow.maxConsecutiveErrors) {
        log({ event: "shadow_stop", state: "held", code: "shadow_error_limit", consecutiveErrors, observations });
        return { state: "held", code: "shadow_error_limit", observations, consecutiveErrors };
      }
    }
    if (signal?.aborted) return { state: "stopped", code: "signal", observations };
    await sleep(shadowDelayMs(cfg.shadow, consecutiveErrors, random), signal);
  }
}
