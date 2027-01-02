// Read-only app-server probe connection (plan v0.7 §9.3,
// slice B): newline-delimited JSON-RPC framing reusing the
// proven provider-connection.mjs pattern (initialize ->
// initialized, id correlation, bounded request timeout),
// but the request surface is an allowlist of exactly the
// two read methods, so no turn/thread frame can be written
// through it at all. The caller owns spawning the child
// (account home env, protected creation) and killing it;
// close() ends stdin and fails pending reads.
const isPlain = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
function fail(code, extra = {}) {
  const e = new Error(code); e.code = code;
  Object.assign(e, extra); throw e;
}

/** The only methods a probe connection may ever write. */
export const PROBE_READ_METHODS = Object.freeze([
  "account/read", "account/rateLimits/read",
]);
export const PROBE_DEFAULT_DEADLINE_MS = 15_000;

/**
 * Minimal read-only app-server connection over a spawned
 * child's stdio, same NDJSON JSON-RPC framing as
 * provider-connection.mjs. `request` refuses any method
 * outside PROBE_READ_METHODS before writing a byte, so this
 * connection cannot open a turn even if misused. The caller
 * owns spawning (home env, protected creation) and killing
 * the child; close() ends stdin and fails pending reads.
 */
export function createAppServerProbeConnection({
  child, now = () => Date.now(),
  requestTimeoutMs = PROBE_DEFAULT_DEADLINE_MS,
  assertVersionPin = null, providerVersionPin = null,
} = {}) {
  const stdin = child?.stdin ?? child?.streams?.stdin;
  const stdout = child?.stdout ?? child?.streams?.stdout;
  if (!stdin?.write || !stdout?.on) {
    fail("probe_connection_unavailable");
  }
  let nextId = 1;
  let buffer = "";
  let closed = false;
  let initialized = false;
  const pending = new Map();
  const settleAll = (code) => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error(code), { code }));
    }
    pending.clear();
  };
  const onClose = () => {
    if (closed) return;
    closed = true;
    settleAll("probe_connection_lost");
  };
  stdout.setEncoding?.("utf8");
  stdout.on("data", (chunk) => {
    buffer += String(chunk);
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      if (!isPlain(frame) || typeof frame.method === "string") {
        continue; // notifications/server requests: read-only
      }
      const p = pending.get(frame.id);
      if (!p) continue;
      pending.delete(frame.id);
      clearTimeout(p.timer);
      if (frame.error) {
        p.reject(Object.assign(new Error("provider_rpc_error"),
          { code: "provider_rpc_error", rpcError: frame.error }));
      } else {
        p.resolve(frame.result ?? {});
      }
    }
  });
  stdout.on("close", onClose);
  stdout.on("error", onClose);
  stdin.on?.("error", onClose);

  function rawRequest(method, params, timeoutMs) {
    if (closed) {
      return Promise.reject(Object.assign(
        new Error("probe_connection_lost"),
        { code: "probe_connection_lost" }));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(new Error("probe_deadline_exceeded"),
          { code: "probe_deadline_exceeded" }));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        stdin.write(`${JSON.stringify(
          { jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  return Object.freeze({
    get closed() { return closed; },
    async initialize({ deadlineMs = requestTimeoutMs } = {}) {
      if (initialized) return;
      const result = await rawRequest("initialize", {
        clientInfo: { name: "kanso-local-node-daemon",
          version: "1" },
        capabilities: { experimentalApi: false },
      }, Math.max(1, Math.min(deadlineMs, requestTimeoutMs)));
      if (!isPlain(result)) fail("probe_initialize_failed");
      // Same version-pin discipline as the session connection.
      assertVersionPin?.(providerVersionPin, result);
      stdin.write(`${JSON.stringify({ jsonrpc: "2.0",
        method: "initialized", params: {} })}\n`);
      initialized = true;
    },
    async request(method, params = {}, { deadlineMs } = {}) {
      if (!PROBE_READ_METHODS.includes(method)) {
        fail("probe_method_refused", { method });
      }
      if (!initialized) fail("probe_not_initialized");
      const budget = deadlineMs === undefined
        ? requestTimeoutMs
        : Math.min(deadlineMs, requestTimeoutMs);
      if (!Number.isFinite(budget) || budget <= 0) {
        fail("probe_deadline_exceeded");
      }
      return rawRequest(method, params, budget);
    },
    close() {
      try { stdin.end?.(); } catch { /* already closed */ }
      onClose();
    },
    // now is part of the seam for callers stamping probes.
    now,
  });
}
