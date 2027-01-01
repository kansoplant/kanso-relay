// Retained provider connection to the owned child (plan v0.5
// §2, ADR-0050): one connection is anchor, delivery and
// approval channel. The owned child is `codex app-server` on
// private stdio, whose native transport is newline-delimited
// JSON-RPC; the pinned AgentWorkforce frame/upgrade_request/
// Decoder framing is the WebSocket proxy path to an EXISTING
// session inside the Rust helper (sessionMode existing-proxy,
// loadedOnly), which cannot retain this child's connection,
// start its thread or surface its approvals — so it is not
// rewritten here and the helper transport is not substituted
// (ADR-0050). This adapter implements the supervisor
// connection contract plus the delivery transport's
// frame-write gate: the gate callback and grant deadline are
// rechecked synchronously immediately before the turn/start
// frame is written, with no await between check and write.
// Approval responses are never gated by the delivery grant —
// servicing an already-started turn continues after expiry.
//
// Initialization is enforced (initialize -> version pin ->
// initialized); thread/start applies the full policy and
// records only provider-reported effective facts.
//
// Server-initiated requests arriving while a turn/start is in
// flight (before its response names the turn) are buffered,
// never refused for having no active turn yet, and flushed in
// order once the transport releases the buffer against the
// exact returned turn id.
import {
  assertProviderVersionPin, buildThreadStartParams,
  configuredMcpServersFromConfigRead, validateHookFacts,
  validateMcpStatus, validateProviderPolicy,
  validateThreadStartFacts,
} from "./provider-policy.mjs";

export {
  SANDBOX_MODES, SANDBOX_WIRE_MODES, APPROVAL_POLICIES,
  validateProviderPolicy,
} from "./provider-policy.mjs";

function fail(code, extra = {}) {
  const e = new Error(code); e.code = code; Object.assign(e, extra);
  throw e;
}
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;

export class ProviderConnection {
  #child; #requested; #policy; #providerVersionPin;
  #now; #timeoutMs; #initialized = false;
  #stdin; #nextId = 1;
  #pending = new Map(); // id -> {resolve, reject, timer}
  #turnWaiters = new Map(); // turnId -> {resolve, reject}
  #completedTurns = new Map(); // turnId -> status (early arrival)
  #serverHandler = null;
  #closeHandler = null;
  #buffering = false;
  #buffered = [];
  #activeTurnId = null;
  #closed = false;
  #buffer = "";
  threadFacts = null;
  serverInfo = null;

  constructor({ child, requested, policy = null,
    providerVersionPin = null, now = () => Date.now(),
    requestTimeoutMs = 30000 }) {
    this.#child = child;
    this.#requested = requested;
    // Full policy + pin ride factory/requested; absence fails
    // closed (a bare approval string is not a policy).
    this.#policy = policy ?? requested?.policy ?? null;
    this.#providerVersionPin = providerVersionPin ??
      requested?.providerVersionPin ?? null;
    this.#now = now;
    this.#timeoutMs = requestTimeoutMs;
    const stdin = child?.stdin ?? child?.streams?.stdin;
    const stdout = child?.stdout ?? child?.streams?.stdout;
    if (!stdin?.write || !stdout?.on) {
      fail("owned_connection_unavailable");
    }
    this.#stdin = stdin;
    stdout.setEncoding?.("utf8");
    stdout.on("data", (chunk) => this.#onData(String(chunk)));
    stdout.on("close", () => this.#onClose());
    stdout.on("error", () => this.#onClose());
    stdin.on?.("error", () => this.#onClose());
  }

  get closed() { return this.#closed; }
  get activeTurnId() { return this.#activeTurnId; }

  #onData(chunk) {
    this.#buffer += chunk;
    let idx;
    while ((idx = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, idx).trim();
      this.#buffer = this.#buffer.slice(idx + 1);
      if (!line) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      this.#onFrame(frame);
    }
  }

  #onFrame(frame) {
    if (!isPlain(frame)) return;
    if (isNonEmptyString(frame.method) && frame.id !== undefined) {
      // Server-initiated request (approvals): buffer while the
      // turn/start response is outstanding.
      const request = { id: frame.id, method: frame.method,
        params: frame.params ?? {} };
      if (this.#buffering) { this.#buffered.push(request); return; }
      this.#serverHandler?.(request);
      return;
    }
    if (isNonEmptyString(frame.method)) {
      this.#onNotification(frame.method, frame.params ?? {});
      return;
    }
    const pending = this.#pending.get(frame.id);
    if (!pending) return;
    this.#pending.delete(frame.id);
    clearTimeout(pending.timer);
    if (frame.error) {
      pending.reject(Object.assign(
        new Error("provider_rpc_error"),
        { code: "provider_rpc_error", rpcError: frame.error }));
    } else {
      pending.resolve(frame.result ?? {});
    }
  }

  #onNotification(method, params) {
    if (method !== "turn/completed" && method !== "turn/failed") return;
    const turnId = params.turn?.id ?? params.turnId;
    if (!isNonEmptyString(turnId)) return;
    const status = params.turn?.status ?? params.status ??
      (method === "turn/failed" ? "failed" : "completed");
    const waiter = this.#turnWaiters.get(turnId);
    if (waiter) {
      this.#turnWaiters.delete(turnId);
      waiter.resolve({ status });
    } else {
      this.#completedTurns.set(turnId, status);
    }
  }

  #onClose() {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(Object.assign(new Error("connection_lost"),
        { code: "connection_lost", frameForwarded: true }));
    }
    this.#pending.clear();
    for (const waiter of this.#turnWaiters.values()) {
      waiter.reject(Object.assign(new Error("connection_lost"),
        { code: "connection_lost", frameForwarded: true }));
    }
    this.#turnWaiters.clear();
    // Buffered approvals die unanswered with the connection.
    this.#buffered = [];
    this.#buffering = false;
    this.#closeHandler?.();
  }

  #write(frame) {
    if (this.#closed) fail("connection_lost", { frameForwarded: false });
    this.#stdin.write(`${JSON.stringify(frame)}\n`);
  }

  #request(method, params, { beforeWrite = null,
    grantValidUntilMs = null } = {}) {
    const id = this.#nextId++;
    // Frame-write gate: synchronous, immediately before the
    // write, no await in between. A refused gate means the
    // frame was never forwarded (proven-not-submitted).
    if (grantValidUntilMs !== null && this.#now() >= grantValidUntilMs) {
      return Promise.resolve({ gateRefused: "delivery_grant_expired" });
    }
    if (beforeWrite && beforeWrite() !== true) {
      return Promise.resolve({ gateRefused: "frame_write_gate_refused" });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(Object.assign(new Error("provider_request_timeout"),
          { code: "provider_request_timeout", frameForwarded: true }));
      }, this.#timeoutMs);
      timer.unref?.();
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.#write({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  /** Prove the answering server is the owned child, then init. */
  async proveOwnedChild(child) {
    if (!child || child.pid !== this.#child.pid ||
        child.creationIdentity !== this.#child.creationIdentity) {
      return { owned: false };
    }
    if (this.#initialized) return { owned: true };
    const result = await this.#request("initialize", {
      clientInfo: { name: "kanso-local-node-daemon", version: "1" },
      capabilities: { experimentalApi: false },
    });
    if (result.gateRefused || !isPlain(result)) return { owned: false };
    // Version pin enforced against the observed userAgent
    // before the connection is usable for anything else.
    assertProviderVersionPin(this.#providerVersionPin, result);
    this.serverInfo = result;
    this.#write({ jsonrpc: "2.0", method: "initialized", params: {} });
    this.#initialized = true;
    return { owned: true };
  }

  async loadedThreads() {
    const result = await this.#request("thread/loaded/list", {});
    const ids = result.data ?? result.threadIds ?? result.threads ?? [];
    return Array.isArray(ids)
      ? ids.map((v) => (typeof v === "string" ? v : v?.id))
          .filter(isNonEmptyString)
      : [];
  }

  async threadStart({ requested }) {
    if (!this.#initialized) fail("provider_not_initialized");
    const policy = validateProviderPolicy(
      isPlain(requested?.policy) ? requested.policy : this.#policy);
    const model = requested?.model ?? this.#requested?.model;
    const cwd = requested?.cwd ?? this.#requested?.cwd;
    // MCP inventory first: overrides disable every configured
    // server outside the allowlist; an allowlisted server that
    // is not configured is a blocker, never invented.
    const inventory = await this.#request("config/read",
      { cwd, includeLayers: false });
    const params = buildThreadStartParams({
      model, cwd, policy,
      configuredMcpServers:
        configuredMcpServersFromConfigRead(inventory),
    });
    const result = await this.#request("thread/start", params);
    const facts = validateThreadStartFacts(result,
      { model, cwd, policy });
    // Effective MCP set for this exact thread, all pages.
    const pages = [];
    let cursor = null;
    do {
      const page = await this.#request("mcpServerStatus/list", {
        threadId: facts.threadId, detail: "toolsAndAuthOnly",
        ...(cursor ? { cursor } : {}),
      });
      pages.push(page);
      cursor = isNonEmptyString(page?.nextCursor)
        ? page.nextCursor : null;
      if (pages.length > 32) {
        fail("provider_effective_facts_unavailable");
      }
    } while (cursor);
    const mcpServers = validateMcpStatus(pages, policy);
    const hooksResult = await this.#request("hooks/list",
      { cwds: [cwd] });
    const effectiveConfig = await this.#request("config/read",
      { cwd, includeLayers: false });
    const hookTrust = validateHookFacts(
      { hooksResult, configResult: effectiveConfig, policy });
    this.threadFacts = Object.freeze({
      threadId: facts.threadId,
      model: facts.model,
      workspaceCwd: facts.workspaceCwd,
      // Observed policy only: every field above was reported
      // by the provider, none copied from the request.
      policy: Object.freeze({
        sandbox: facts.sandbox,
        approval: facts.approval,
        networkAccess: facts.networkAccess,
        mcpServers,
        ...(hookTrust !== null ? { hookTrust } : {}),
      }),
    });
    return { threadId: facts.threadId };
  }

  /** Transport: start buffering approvals for a submission. */
  beginSubmission() {
    this.#buffering = true;
    this.#buffered = [];
  }

  /** Transport: exact turn known; flush buffered approvals. */
  releaseApprovalBuffer(turnId) {
    this.#activeTurnId = turnId;
    this.#buffering = false;
    const buffered = this.#buffered;
    this.#buffered = [];
    for (const request of buffered) this.#serverHandler?.(request);
    return buffered.length;
  }

  /** Transport: submission settled; drop stale buffer/active. */
  endSubmission(turnId) {
    if (this.#activeTurnId === turnId) this.#activeTurnId = null;
    if (this.#buffering) {
      // Turn never started: buffered asks cannot belong to a
      // live turn; refuse them explicitly, never hold them.
      this.#buffering = false;
      const buffered = this.#buffered;
      this.#buffered = [];
      for (const request of buffered) {
        this.respondError(request.id, -32000, "turn_not_started");
      }
    }
  }

  async turnStart({ threadId, text, clientUserMessageId = null,
    grantValidUntilMs = null, beforeWrite = null }) {
    let result;
    try {
      result = await this.#request("turn/start", {
        threadId,
        input: [{ type: "text", text }],
        ...(clientUserMessageId ? { clientUserMessageId } : {}),
      }, { beforeWrite, grantValidUntilMs });
    } catch (err) {
      if (err?.code === "provider_rpc_error") {
        // Explicit provider refusal: no turn was created.
        return { ok: false, frameForwarded: true,
          explicitRefusal: true, code: "turn_refused" };
      }
      throw err; // ambiguous: frame may have been forwarded
    }
    if (result.gateRefused) {
      return { ok: false, frameForwarded: false, code: result.gateRefused };
    }
    const turnId = result.turn?.id ?? result.turnId;
    if (!isNonEmptyString(turnId)) {
      fail("turn_unconfirmed", { frameForwarded: true });
    }
    return { turnId };
  }

  waitTurnCompleted(turnId) {
    if (this.#completedTurns.has(turnId)) {
      return Promise.resolve(
        { status: this.#completedTurns.get(turnId) });
    }
    if (this.#closed) {
      return Promise.reject(Object.assign(new Error("connection_lost"),
        { code: "connection_lost", frameForwarded: true }));
    }
    return new Promise((resolve, reject) => {
      this.#turnWaiters.set(turnId, { resolve, reject });
    });
  }

  async closeThread(threadId) {
    if (!threadId || this.#closed) return;
    await this.#request("thread/unsubscribe", { threadId })
      .catch(() => {});
  }

  onServerRequest(fn) { this.#serverHandler = fn; }
  onClose(fn) { this.#closeHandler = fn; }

  respond(id, result) {
    this.#write({ jsonrpc: "2.0", id, result });
  }

  respondError(id, code, message) {
    this.#write({ jsonrpc: "2.0", id, error: { code, message } });
  }

  close() {
    try { this.#stdin.end?.(); } catch { /* already closed */ }
    this.#onClose();
  }
}

/**
 * Connection factory for the supervisor (owned child only).
 * Production wiring passes the configured full policy and
 * provider version pin here; without them thread/start and
 * initialize fail closed rather than guessing.
 */
export function createProviderConnectionFactory({
  now, requestTimeoutMs, policy = null, providerVersionPin = null,
} = {}) {
  return async (child, requested) => new ProviderConnection({
    child, requested, policy, providerVersionPin, now,
    requestTimeoutMs,
  });
}
