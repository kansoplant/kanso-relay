// Narrow approval broker on the single anchor/delivery
// connection (plan v0.5 §2). Whitelist-only server requests;
// unknown methods and other-thread requests are refused
// immediately, never held. Requests arriving while turn/start
// is still in flight are buffered and resolved against the
// exact returned turn, never prematurely refused. Each held
// request gets a single-use reference bound to launchId+
// threadId+turnId+requestId+method+params digest, journaled
// before it is surfaced; turn end, retirement and connection
// loss invalidate every pending reference, and a provider
// request ID is never reusable on this connection. Responses
// are encoded per method (approval-encoding.mjs). Never
// auto-approve, never weaken policy, never session scope.
import { randomUUID } from "node:crypto";
import { hashOfJson } from "../launcher/evidence.mjs";
import {
  encodeApprovalDecline, encodeApprovalResponse,
  validateApprovalParams,
} from "./approval-encoding.mjs";
import { isNonEmptyString, isPlainObject } from "./errors.mjs";

export const APPROVAL_TTL_MS = 15 * 60_000;
const MAX_BUFFERED = 16;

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
const validRequestId = (id) =>
  isNonEmptyString(id) || (Number.isInteger(id) && id >= 0);

/**
 * Connection contract: respond(requestId, result) and
 * respondError(requestId, code, message) write on the same
 * retained connection that issued turn/start. Journal contract:
 * append(entry) must durably record before returning.
 * Optional authorizer({reference, decision, decidedBy,
 * authContext, binding}) -> true | {ok:true} is the production
 * authenticated-human surface; when configured, the internal
 * authenticated flag alone never authorizes a decision.
 */
export class ApprovalBroker {
  #connection; #journal; #now; #setTimer; #clearTimer;
  #ttlMs; #idFactory; #onStatus; #authorizer; #decisionGate;
  #pending = new Map(); // reference -> held request
  #buffered = []; // requests seen during turn/start submission
  #seenRequestIds = new Set();
  #activeTurnId = null;
  #submitting = false;
  #connectionAlive = true;
  launchId; threadId;

  constructor({ connection, launchId, threadId, journal,
    now = () => Date.now(), setTimer = setTimeout,
    clearTimer = clearTimeout, ttlMs = APPROVAL_TTL_MS,
    idFactory = () => randomUUID(), onStatus = () => {},
    authorizer = null, decisionGate = null }) {
    this.#connection = connection;
    this.#journal = journal;
    this.#now = now; this.#setTimer = setTimer;
    this.#clearTimer = clearTimer; this.#ttlMs = ttlMs;
    this.#idFactory = idFactory; this.#onStatus = onStatus;
    this.#authorizer = authorizer;
    // Ownership-boundary gate (disable/quarantine/barrier)
    // rechecked when an approval arrives and again before
    // any decision frame is written (P1-5).
    this.#decisionGate = decisionGate;
    this.launchId = launchId; this.threadId = threadId;
  }

  get activeTurnId() { return this.#activeTurnId; }
  get submitting() { return this.#submitting; }

  /** Open the submission window before turn/start is sent. */
  beginSubmission() {
    if (!this.#connectionAlive || this.#submitting ||
        this.#activeTurnId) return false;
    this.#submitting = true;
    return true;
  }

  /** Submission failed: buffered asks fail closed, unanswered
   *  by any decision, refused with an explicit error. */
  abortSubmission(code = "approval_submission_failed") {
    const buffered = this.#buffered.splice(0);
    this.#submitting = false;
    for (const entry of buffered) this.#refuse(entry.request, code);
    return { refused: buffered.length };
  }

  /**
   * Bind the exact returned turn and flush buffered requests:
   * matching asks are journaled and held, unresolvable or
   * mismatched identity fails closed.
   */
  beginTurn(turnId) {
    if (this.#activeTurnId && this.#activeTurnId !== turnId) {
      this.#invalidatePending("turn_superseded", true);
    }
    this.#activeTurnId = turnId;
    this.#submitting = false;
    const buffered = this.#buffered.splice(0);
    return buffered.map((entry) =>
      entry.reqTurn === turnId
        ? this.#hold(entry)
        : this.#refuse(entry.request, "approval_other_turn"));
  }

  /** Terminal turn end: settle + invalidate its references so
   *  no delayed decision can act on a successor turn. */
  endTurn(turnId) {
    if (this.#activeTurnId !== turnId) return { invalidated: 0 };
    this.#activeTurnId = null;
    return this.#invalidatePending("turn_ended", true, turnId);
  }

  /** Retirement: every pending/buffered reference dies here. */
  invalidateAll(reason = "retired") {
    const buffered = this.#buffered.splice(0);
    this.#submitting = false;
    for (const entry of buffered) {
      this.#refuse(entry.request, "approval_retired");
    }
    this.#activeTurnId = null;
    return this.#invalidatePending(reason, true);
  }

  #invalidatePending(reason, writeDecline, onlyTurnId = null) {
    let invalidated = 0;
    for (const held of [...this.#pending.values()]) {
      if (onlyTurnId && held.binding.turnId !== onlyTurnId) continue;
      this.#pending.delete(held.reference);
      this.#clearTimer(held.timer);
      invalidated += 1;
      if (writeDecline && this.#connectionAlive) {
        const enc = encodeApprovalDecline(
          held.binding.method, held.params);
        if (enc.ok) {
          try {
            this.#connection.respond(held.requestId, enc.result);
          } catch { /* connection dying; ref already dead */ }
        }
      }
      this.#journal.append({ type: "approval_invalidated",
        reference: held.reference, ...held.binding, reason });
    }
    return { invalidated };
  }

  #refuse(request, code) {
    if (validRequestId(request?.id)) {
      try {
        this.#connection.respondError(request.id, -32601, code);
      } catch { /* connection dying; refusal still recorded */ }
    }
    this.#onStatus({ type: "approval_refused", code,
      method: request?.method ?? null });
    return { held: false, refused: true, code };
  }

  /**
   * Handle one server-initiated request. Held only for a
   * whitelisted, well-formed request on this launch's thread
   * and the active turn; during submission it is buffered for
   * exact-turn resolution; everything else is refused now.
   */
  handleServerRequest(request) {
    if (!this.#connectionAlive) {
      return { held: false, refused: true, code: "connection_lost" };
    }
    const { id, method, params } = request ?? {};
    if (!WHITELIST.has(method)) {
      return this.#refuse(request,
        "approval_method_not_whitelisted");
    }
    if (!validRequestId(id) || !isPlainObject(params)) {
      return this.#refuse(request, "approval_request_malformed");
    }
    if (this.#seenRequestIds.has(String(id))) {
      return this.#refuse(request, "approval_request_id_reused");
    }
    const reqThread = params.threadId ?? params.thread_id ?? null;
    const reqTurn = params.turnId ?? params.turn_id ?? null;
    if (reqThread !== this.threadId) {
      return this.#refuse(request, "approval_other_thread");
    }
    const valid = validateApprovalParams(method, params);
    if (!valid.ok) return this.#refuse(request, valid.code);
    const gate = this.#gateBlocker();
    if (gate) return this.#refuse(request, gate);
    const entry = { request, reqTurn, receivedAtMs: this.#now() };
    if (this.#submitting && !this.#activeTurnId) {
      if (this.#buffered.length >= MAX_BUFFERED) {
        return this.#refuse(request, "approval_buffer_full");
      }
      this.#seenRequestIds.add(String(id));
      this.#buffered.push(entry);
      this.#onStatus({ type: "approval_buffered", method });
      return { held: false, buffered: true };
    }
    if (!this.#activeTurnId || reqTurn !== this.#activeTurnId) {
      return this.#refuse(request, "approval_no_active_turn");
    }
    this.#seenRequestIds.add(String(id));
    return this.#hold(entry);
  }

  #hold({ request, reqTurn, receivedAtMs }) {
    const { id, method, params } = request;
    const binding = {
      launchId: this.launchId, threadId: this.threadId,
      turnId: reqTurn, requestId: id, method,
      paramsDigest: hashOfJson(params ?? {}),
    };
    const reference = `apr_${this.#idFactory()}`;
    const expiresAtMs = receivedAtMs + this.#ttlMs;
    // Journaled before surfacing: if the journal write fails,
    // decline (method-encoded) rather than hold unrecorded.
    try {
      this.#journal.append({ type: "approval_requested",
        reference, ...binding, expiresAtMs });
    } catch {
      const enc = encodeApprovalDecline(method, params);
      if (enc.ok) {
        try { this.#connection.respond(id, enc.result); }
        catch { /* recorded below */ }
      }
      this.#onStatus({ type: "approval_journal_failed", method });
      return { held: false, refused: true,
        code: "approval_journal_failed" };
    }
    if (this.#now() >= expiresAtMs) {
      const enc = encodeApprovalDecline(method, params);
      if (enc.ok) {
        try { this.#connection.respond(id, enc.result); }
        catch { /* expiry recorded below */ }
      }
      this.#journal.append({ type: "approval_expired",
        reference, ...binding });
      return { held: false, refused: true,
        code: "approval_expired" };
    }
    const timer = this.#setTimer(
      () => this.#expire(reference), expiresAtMs - this.#now());
    timer?.unref?.();
    this.#pending.set(reference, { reference, binding,
      requestId: id, params, expiresAtMs, timer });
    this.#onStatus({ type: "approval_held", reference, method,
      expiresAtMs });
    return { held: true, reference, expiresAtMs };
  }

  #expire(reference) {
    const held = this.#pending.get(reference);
    if (!held) return;
    this.#pending.delete(reference);
    if (this.#connectionAlive &&
        held.binding.turnId === this.#activeTurnId) {
      const enc = encodeApprovalDecline(
        held.binding.method, held.params);
      if (enc.ok) {
        try {
          this.#connection.respond(held.requestId, enc.result);
        } catch { /* turn settles however provider settles it */ }
      }
    }
    this.#journal.append({ type: "approval_expired",
      reference, ...held.binding });
    this.#onStatus({ type: "approval_expired", reference });
  }

  #gateBlocker() {
    if (!this.#decisionGate) return null;
    try {
      const code = this.#decisionGate();
      return typeof code === "string" && code ? code : null;
    } catch { return "approval_authority_unavailable"; }
  }

  #authorized(input, held) {
    if (this.#authorizer) {
      try {
        const verdict = this.#authorizer({ ...input,
          binding: { ...held.binding } });
        return verdict === true || verdict?.ok === true;
      } catch { return false; }
    }
    return input.authenticated === true;
  }

  /**
   * Authenticated human decision for one exact live reference.
   * Unknown, expired, answered, cross-turn or unauthenticated
   * decisions write nothing. Encoding failures (missing
   * answers, widening permissions) write nothing and do not
   * consume the reference. Single-use otherwise: consumed
   * before the response is written.
   */
  decide(input = {}) {
    const { reference, decision } = input;
    if (decision !== "accept" && decision !== "decline") {
      return { ok: false, code: "decision_not_allowed",
        wrote: false };
    }
    const held = this.#pending.get(reference);
    if (!held || !this.#connectionAlive) {
      return { ok: false, code: "decision_reference_unknown",
        wrote: false };
    }
    // Exact live binding: launch/thread/turn/request/method.
    const b = held.binding;
    const expected = { launchId: this.launchId,
      threadId: this.threadId, turnId: this.#activeTurnId,
      requestId: b.requestId, method: b.method };
    for (const [key, value] of Object.entries(expected)) {
      if (b[key] !== value ||
          (input[key] !== undefined && input[key] !== value)) {
        return { ok: false, code: "decision_binding_mismatch",
          wrote: false };
      }
    }
    const gate = this.#gateBlocker();
    if (gate) {
      // Authority lost while held: decline + invalidate
      // every reference, never write the accept frame.
      this.invalidateAll(gate);
      return { ok: false, code: gate, wrote: true };
    }
    if (!this.#authorized(input, held)) {
      return { ok: false, code: "decision_unauthenticated",
        wrote: false };
    }
    if (this.#now() >= held.expiresAtMs) {
      this.#clearTimer(held.timer);
      this.#expire(reference);
      return { ok: false, code: "decision_reference_expired",
        wrote: false };
    }
    const enc = encodeApprovalResponse(b.method, decision, {
      params: held.params, answers: input.answers ?? null,
      permissions: input.permissions ?? null });
    if (!enc.ok) return { ok: false, code: enc.code, wrote: false };
    this.#pending.delete(reference);
    this.#clearTimer(held.timer);
    this.#journal.append({ type: "approval_decided", reference,
      ...b, decision, decidedBy: input.decidedBy ?? null });
    this.#connection.respond(held.requestId, enc.result);
    return { ok: true, wrote: true, decision };
  }

  /**
   * Connection loss drops every pending/buffered reference
   * unanswered; the attempt settles in_doubt and no later
   * decision can approve anything on a replacement session.
   */
  connectionLost() {
    this.#connectionAlive = false;
    const buffered = this.#buffered.splice(0);
    this.#submitting = false;
    const dropped = [...this.#pending.values()];
    for (const held of dropped) {
      this.#clearTimer(held.timer);
      this.#journal.append({
        type: "approval_dropped_connection_lost",
        reference: held.reference, ...held.binding });
    }
    this.#pending.clear();
    this.#activeTurnId = null;
    return { dropped: dropped.length + buffered.length,
      settlement: "in_doubt" };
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
