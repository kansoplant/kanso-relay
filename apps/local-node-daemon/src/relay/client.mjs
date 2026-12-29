// Real KANSO Relay HTTP client for the narrow single-route daemon.
// No automatic retry of any POST: a lost response is ambiguous and the
// caller must reconcile (lookup / retained identical evidence replay),
// never blindly resend. Tokens are read from env at call time and are
// never logged or included in errors.
import { tokenFromEnv } from "./config.mjs";

export class RelayHttpError extends Error {
  constructor(code, status = null) { super(code); this.code = code; this.status = status; }
}

export class RelayClient {
  #cfg; #fetch; #env;
  constructor(cfg, { fetchImpl = fetch, env = process.env } = {}) {
    this.#cfg = cfg; this.#fetch = fetchImpl; this.#env = env;
  }
  async #call(method, path, { tokenKind = "agent", body } = {}) {
    if (!this.#cfg.enabled) throw new RelayHttpError("relay_disabled");
    const token = tokenFromEnv(this.#cfg, tokenKind, this.#env);
    let res;
    try {
      res = await this.#fetch(`${this.#cfg.baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        // RR-03: never follow redirects. A 307/308 would silently
        // re-send a state-changing POST and break the one-request /
        // no-blind-resend boundary; surface it as outcome unknown.
        redirect: "error",
        signal: AbortSignal.timeout(this.#cfg.timeoutMs),
      });
    } catch {
      // Network/timeout: outcome unknown for POST, unavailable for GET.
      throw new RelayHttpError(method === "GET" ? "relay_unavailable" : "relay_outcome_unknown");
    }
    let data = null;
    try { data = await res.json(); } catch {
      // RR-02-R2: headers arrived but the body was truncated, timed
      // out or is not JSON. A successful POST may already have
      // committed, so preserve outcome uncertainty (no blind retry;
      // reconcile first). Definite HTTP errors keep their status;
      // GET stays response-malformed.
      if (res.ok && method !== "GET") throw new RelayHttpError("relay_outcome_unknown", res.status);
      if (!res.ok) throw new RelayHttpError("relay_http_error", res.status);
      throw new RelayHttpError("relay_response_malformed", res.status);
    }
    if (!res.ok) throw new RelayHttpError(data?.code ?? data?.error?.code ?? "relay_http_error", res.status);
    if (data === null || typeof data !== "object") {
      throw new RelayHttpError(method === "GET" ? "relay_response_malformed" : "relay_outcome_unknown", res.status);
    }
    return data;
  }
  health() { return this.#call("GET", "/health"); }
  queuePending(limit = 1) { return this.#call("GET", `/queue?status=pending&limit=${limit}`); }
  claimOne() {
    const body = { limit: 1 };
    if (this.#cfg.registrationId) body.registrationId = this.#cfg.registrationId;
    return this.#call("POST", "/queue/claim", { body });
  }
  renew(batchId) { return this.#call("POST", "/queue/renew", { body: { batchId } }); }
  ack(batchId, entryIds) { return this.#call("POST", "/queue/ack", { body: { batchId, entryIds } }); }
  requestAdmission(deliveryId, attemptId, body) {
    return this.#call("POST", `/deliveries/${deliveryId}/attempts/${attemptId}/admission`, { tokenKind: "node", body });
  }
  lookupAdmission(deliveryId, attemptId, commandId) {
    return this.#call("GET", `/deliveries/${deliveryId}/attempts/${attemptId}/admission?commandId=${encodeURIComponent(commandId)}`, { tokenKind: "node" });
  }
  submitEvidence(deliveryId, attemptId, body) {
    // Caller must replay the retained byte-identical payload (I-03).
    return this.#call("POST", `/deliveries/${deliveryId}/attempts/${attemptId}/evidence`, { tokenKind: "node", body });
  }
}
