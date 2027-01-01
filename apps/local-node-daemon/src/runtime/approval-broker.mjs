// Narrow approval broker on the single anchor/delivery
// connection (plan v0.5 §2). Whitelist-only server requests;
// unknown methods and other-thread requests are refused
// immediately, never held. Each held request gets a single-use
// reference bound to launchId+threadId+turnId+requestId+method
// +params digest, journaled before it is surfaced. Only an
// authenticated decision naming that exact reference is
// written back. Never auto-approve, never weaken policy:
// the only decisions are accept / decline for that one request.
import { randomUUID } from "node:crypto";
import { hashOfJson } from "../launcher/evidence.mjs";

export const APPROVAL_TTL_MS = 15 * 60_000;

export const APPROVAL_METHODS = Object.freeze([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  // Legacy aliases for the same approval kinds.
  "execCommandApproval",
  "applyPatchApproval",
]);
const WHITELIST = new Set(APPROVAL_METHODS);

/**
 * Connection contract: respond(requestId, result) and
 * respondError(requestId, code, message) write on the same
 * retained connection that issued turn/start. Journal contract:
 * append(entry) must durably record before returning.
 */
export class ApprovalBroker {
  #connection; #journal; #now; #setTimer; #clearTimer;
  #ttlMs; #idFactory; #onStatus;
  #pending = new Map(); // reference -> held request
  #activeTurnId = null;
  #connectionAlive = true;
  launchId; threadId;

  constructor({ connection, launchId, threadId, journal,
    now = () => Date.now(), setTimer = setTimeout,
    clearTimer = clearTimeout, ttlMs = APPROVAL_TTL_MS,
    idFactory = () => randomUUID(), onStatus = () => {} }) {
    this.#connection = connection;
    this.#journal = journal;
    this.#now = now; this.#setTimer = setTimer;
    this.#clearTimer = clearTimer; this.#ttlMs = ttlMs;
    this.#idFactory = idFactory; this.#onStatus = onStatus;
    this.launchId = launchId; this.threadId = threadId;
  }

  beginTurn(turnId) { this.#activeTurnId = turnId; }
  endTurn(turnId) {
    if (this.#activeTurnId === turnId) this.#activeTurnId = null;
  }

  #refuse(request, code) {
    try {
      this.#connection.respondError(request.id, -32601, code);
    } catch { /* connection dying; refusal still recorded */ }
    this.#onStatus({ type: "approval_refused", code,
      method: request.method ?? null });
    return { held: false, refused: true, code };
  }

  /**
   * Handle one server-initiated request. Returns {held:true,
   * reference} only for a whitelisted request on this launch's
   * thread and active turn; everything else is refused now.
   */
  handleServerRequest(request) {
    if (!this.#connectionAlive) {
      return { held: false, refused: true, code: "connection_lost" };
    }
    const { id, method, params } = request ?? {};
    if (!WHITELIST.has(method)) {
      return this.#refuse(request, "approval_method_not_whitelisted");
    }
    const reqThread = params?.threadId ?? params?.thread_id ?? null;
    const reqTurn = params?.turnId ?? params?.turn_id ?? null;
    if (reqThread !== this.threadId) {
      return this.#refuse(request, "approval_other_thread");
    }
    if (!this.#activeTurnId || reqTurn !== this.#activeTurnId) {
      return this.#refuse(request, "approval_no_active_turn");
    }
    const binding = {
      launchId: this.launchId, threadId: this.threadId,
      turnId: reqTurn, requestId: id, method,
      paramsDigest: hashOfJson(params ?? {}),
    };
    const reference = `apr_${this.#idFactory()}`;
    const expiresAtMs = this.#now() + this.#ttlMs;
    // Journaled before surfacing: if the journal write fails,
    // decline immediately rather than hold an unrecorded ask.
    try {
      this.#journal.append({ type: "approval_requested",
        reference, ...binding, expiresAtMs });
    } catch {
      try {
        this.#connection.respond(id, { decision: "decline" });
      } catch { /* recorded below */ }
      this.#onStatus({ type: "approval_journal_failed", method });
      return { held: false, refused: true,
        code: "approval_journal_failed" };
    }
    const timer = this.#setTimer(
      () => this.#expire(reference), this.#ttlMs);
    timer?.unref?.();
    this.#pending.set(reference,
      { reference, binding, requestId: id, expiresAtMs, timer });
    this.#onStatus({ type: "approval_held", reference, method,
      expiresAtMs });
    return { held: true, reference, expiresAtMs };
  }

  #expire(reference) {
    const held = this.#pending.get(reference);
    if (!held) return;
    this.#pending.delete(reference);
    // Expiry declines on the still-live connection (§2).
    if (this.#connectionAlive) {
      try {
        this.#connection.respond(held.requestId,
          { decision: "decline" });
      } catch { /* turn settles however provider settles it */ }
    }
    this.#journal.append({ type: "approval_expired",
      reference, ...held.binding });
    this.#onStatus({ type: "approval_expired", reference });
  }

  /**
   * Authenticated human decision for one exact reference.
   * Unknown, expired, already-answered, mismatched or
   * unauthenticated decisions write nothing. Single-use: the
   * reference is consumed before the response is written.
   */
  decide({ reference, decision, authenticated, decidedBy = null }) {
    if (authenticated !== true) {
      return { ok: false, code: "decision_unauthenticated",
        wrote: false };
    }
    if (decision !== "accept" && decision !== "decline") {
      // No accept-for-session / policy-weakening decisions.
      return { ok: false, code: "decision_not_allowed", wrote: false };
    }
    const held = this.#pending.get(reference);
    if (!held || !this.#connectionAlive) {
      return { ok: false, code: "decision_reference_unknown",
        wrote: false };
    }
    if (this.#now() >= held.expiresAtMs) {
      this.#clearTimer(held.timer);
      this.#expire(reference);
      return { ok: false, code: "decision_reference_expired",
        wrote: false };
    }
    this.#pending.delete(reference);
    this.#clearTimer(held.timer);
    this.#journal.append({ type: "approval_decided", reference,
      ...held.binding, decision, decidedBy });
    this.#connection.respond(held.requestId, { decision });
    return { ok: true, wrote: true, decision };
  }

  /**
   * Connection loss drops every pending reference unanswered;
   * the attempt settles in_doubt and no later decision can
   * approve anything on a replacement session.
   */
  connectionLost() {
    this.#connectionAlive = false;
    const dropped = [...this.#pending.values()];
    for (const held of dropped) {
      this.#clearTimer(held.timer);
      this.#journal.append({ type: "approval_dropped_connection_lost",
        reference: held.reference, ...held.binding });
    }
    this.#pending.clear();
    this.#activeTurnId = null;
    return { dropped: dropped.length, settlement: "in_doubt" };
  }

  /** Redacted status: method/reference/expiry, never raw params. */
  pendingSnapshot() {
    return [...this.#pending.values()].map((held) => ({
      reference: held.reference, method: held.binding.method,
      turnId: held.binding.turnId, expiresAtMs: held.expiresAtMs,
      paramsDigest: held.binding.paramsDigest,
    }));
  }
}
