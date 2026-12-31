// Real KANSO Relay HTTP client for the narrow single-route daemon.
// No automatic retry of any POST: a lost response is ambiguous and the
// caller must reconcile (lookup / retained identical evidence replay),
// never blindly resend. Tokens are read from env at call time and are
// never logged or included in errors.
//
// Network allowlist by mode (ADR-0041), enforced here at the client
// layer before any token is read or fetch is issued, so a wrong or
// hostile config/caller cannot widen it: disabled calls nothing;
// shadow calls ONLY GET /health and GET /queue/shadow-summary (the
// passive endpoint — GET /queue requeues expired leases and is
// forbidden in shadow); single_route calls exactly the runner's
// endpoints. Anything else throws relay_endpoint_not_allowed_for_mode.
import { tokenFromEnv } from "./config.mjs";

const SHADOW_ALLOWED = new Set(["GET /health", "GET /queue/shadow-summary"]);
const SINGLE_ROUTE_ALLOWED = new Set([
  "GET /health",
  "POST /queue/claim", "POST /queue/renew", "POST /queue/ack",
  // Gate closure (Step E): fence verify is a passive own-mailbox
  // read; outstanding-check is the G3 pre-claim proof. Shadow
  // never calls either (shadow allowlist above is unchanged).
  "GET /queue/mailbox-fence",
  "POST /node/outstanding-check",
]);
const DELIVERY_PATH = /^\/deliveries\/[^/?#]+\/attempts\/[^/?#]+\/(admission|evidence|defer|disposition-confirm)$/;

export function endpointAllowedForMode(mode, method, path, cfg = null) {
  const pathname = String(path).split("?")[0];
  const key = `${method} ${pathname}`;
  if (mode === "shadow") {
    if (!SHADOW_ALLOWED.has(key)) return false;
    if (pathname === "/health") return path === pathname;
    // AC-04: the only query shadow may send is the exact configured
    // sender allowlist, repeated as senderId in config order.
    const expected = cfg?.shadow?.senderAgentIds ?? [];
    if (expected.length === 0) return false;
    const query = new URLSearchParams(String(path).split("?")[1] ?? "");
    const keys = [...query.keys()];
    const senderIds = query.getAll("senderId");
    return keys.length === expected.length &&
      keys.every((k) => k === "senderId") &&
      senderIds.length === expected.length &&
      senderIds.every((id, i) => id === expected[i]);
  }
  if (mode !== "single_route") return false;
  if (SINGLE_ROUTE_ALLOWED.has(key)) return path === pathname;
  // Gatekeeper ingress check (plan v3 §1.3): with a declared
  // one-claim gatekeeper, single_route may read the passive
  // shadow summary for exactly the pinned expected sender —
  // the same exact-query rule as shadow, nothing wider.
  if (key === "GET /queue/shadow-summary" && cfg?.gatekeeper) {
    const query = new URLSearchParams(String(path).split("?")[1] ?? "");
    const keys = [...query.keys()];
    const senderIds = query.getAll("senderId");
    return keys.length === 1 && keys[0] === "senderId" &&
      senderIds.length === 1 &&
      senderIds[0] === cfg.gatekeeper.expectedSenderAgentId;
  }
  // Admission lookup carries ?commandId=; every other call is bare.
  if (method === "GET" && DELIVERY_PATH.test(pathname)) return pathname.endsWith("/admission");
  // ACK/in-doubt reconcile lookup (disposition contract v1): bare
  // GET /deliveries/<id> only, single_route only, no query widening.
  if (method === "GET" && /^\/deliveries\/[^/?#]+$/.test(pathname)) return path === pathname;
  if (method === "POST" && DELIVERY_PATH.test(pathname)) return path === pathname;
  return false;
}

export class RelayHttpError extends Error {
  constructor(code, status = null) { super(code); this.code = code; this.status = status; }
}

export class RelayClient {
  #cfg; #fetch; #env;
  constructor(cfg, { fetchImpl = fetch, env = process.env } = {}) {
    this.#cfg = cfg; this.#fetch = fetchImpl; this.#env = env;
  }
  async #call(method, path, { tokenKind = "agent", body } = {}) {
    if (!this.#cfg.enabled || this.#cfg.mode === "disabled") throw new RelayHttpError("relay_disabled");
    if (!endpointAllowedForMode(this.#cfg.mode, method, path, this.#cfg)) {
      throw new RelayHttpError("relay_endpoint_not_allowed_for_mode");
    }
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
    if (!res.ok) {
      // Delivery denial codes ride in error.code; guard detail codes
      // (e.g. registration_revoked on a revoked node) in
      // error.details.code. Surface the most specific code so the
      // composition can tell definite denial from operator path.
      const detailCode = data?.error?.details?.code;
      const code = (typeof detailCode === "string" ? detailCode : null) ??
        data?.code ?? data?.error?.code ?? "relay_http_error";
      throw new RelayHttpError(code, res.status);
    }
    if (data === null || typeof data !== "object") {
      throw new RelayHttpError(method === "GET" ? "relay_response_malformed" : "relay_outcome_unknown", res.status);
    }
    return data;
  }
  health() { return this.#call("GET", "/health"); }
  // Handler-passive own-recipient counts for the configured sender
  // allowlist only (AC-04); the only queue read shadow may make.
  shadowSummary() {
    const query = new URLSearchParams();
    // single_route reads only the gatekeeper-pinned sender scope;
    // shadow reads its configured allowlist (AC-04).
    const senderIds = this.#cfg.mode === "single_route"
      ? [this.#cfg.gatekeeper?.expectedSenderAgentId].filter(Boolean)
      : this.#cfg.shadow?.senderAgentIds ?? [];
    for (const id of senderIds) query.append("senderId", id);
    return this.#call("GET", `/queue/shadow-summary?${query}`);
  }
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
  deliveryStatus(deliveryId) {
    // Own-recipient redacted status; ACK reconcile lookup (§4.10).
    return this.#call("GET", `/deliveries/${deliveryId}`);
  }
  submitEvidence(deliveryId, attemptId, body) {
    // Caller must replay the retained byte-identical payload (I-03).
    return this.#call("POST", `/deliveries/${deliveryId}/attempts/${attemptId}/evidence`, { tokenKind: "node", body });
  }
  // Own-recipient mailbox fence snapshot (ADR-0044), agent token:
  // the node credential cannot acquire/release/read the fence, so
  // the operator holds the recipient token for acquire/release
  // and the daemon only verifies the sealed state pre-claim.
  mailboxFence() { return this.#call("GET", "/queue/mailbox-fence"); }
  // G3 outstanding enumeration + journal-anchor continuity proof
  // (node auth). One transaction server-side; over-cap is a
  // conflict/hold, never a partial zero.
  outstandingCheck(body) {
    return this.#call("POST", "/node/outstanding-check", { tokenKind: "node", body });
  }
  // G1 post-claim defer/release (node auth). Caller replays the
  // identical body once on response loss; server dedupes.
  deferAttempt(deliveryId, attemptId, body) {
    return this.#call("POST", `/deliveries/${deliveryId}/attempts/${attemptId}/defer`, { tokenKind: "node", body });
  }
  // G2 canonical confirm for non-evidence dispositions (node auth).
  confirmDisposition(deliveryId, attemptId, body) {
    return this.#call("POST", `/deliveries/${deliveryId}/attempts/${attemptId}/disposition-confirm`, { tokenKind: "node", body });
  }
}
