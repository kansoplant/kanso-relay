// Production S1 adapters for the journal ports (contract §4/§5/§7):
// AdmissionClient (request + current-permission recheck) and
// CanonicalConfirmer (evidence) over the real RelayClient. No blind
// POST retry: admission loss reconciles by historical lookup first,
// evidence loss replays the retained byte-identical payload, and a
// revoked node holds for the operator path instead of falling back
// to another credential.
import {
  DEFINITE_ADMISSION_DENIALS,
  mapAdmissionRequestToS1,
  mapDispositionToEvidence,
  mapS1GrantToJournalGrant,
  validateEvidenceResult,
} from "./s1-mapping.mjs";
import { Disposition, Reason } from "./disposition.mjs";
import {
  buildDeferRequest, buildDispositionConfirm,
  validateDeferResult, validateDispositionConfirm,
} from "./disposition-v2.mjs";

const isRevoked = (err) =>
  err?.code === "registration_revoked" || err?.code === "FORBIDDEN";
const isNotFound = (err) => err?.code === "NOT_FOUND" || err?.status === 404;
const isOutcomeUnknown = (err) =>
  err?.code === "relay_outcome_unknown" || err?.code === "relay_unavailable" ||
  (typeof err?.status === "number" && err.status >= 500);

export class S1AdmissionAdapter {
  #client;
  #registration;
  #store;
  #now;
  #maxClockSkewMs;
  #evaluatePermission;
  /** Last hold per commandId, for disposition classification. */
  holds = new Map();
  provenance = null;
  droppedFields = [];

  constructor({ client, registration, store = null, now, maxClockSkewMs = 30_000, evaluatePermission }) {
    this.#client = client;
    this.#registration = registration;
    this.#store = store;
    this.#now = now;
    this.#maxClockSkewMs = maxClockSkewMs;
    this.#evaluatePermission = evaluatePermission;
  }

  #context(binding) {
    return {
      binding,
      registration: this.#registration,
      // G6 mode fixed pre-claim; grant thread hash must match it.
      evidenceContext: this.#store?.evidenceContext() ?? null,
    };
  }

  #grantResult(s1Grant, binding) {
    const mapped = mapS1GrantToJournalGrant(s1Grant, this.#context(binding));
    if (!mapped.ok) return { kind: "unknown", reasonCode: mapped.reasonCode };
    this.provenance = mapped.provenance;
    return { kind: "granted", grant: mapped.grant };
  }

  /**
   * Historical lookup by exact command (contract §7): returns the
   * committed grant with fresh permission, proven-none (404 for the
   * owning node), or unknown. Never creates a grant.
   */
  async lookupGrant(binding) {
    let s1Grant;
    try {
      s1Grant = await this.#client.lookupAdmission(
        binding.deliveryId, binding.attemptId, binding.commandId);
    } catch (err) {
      if (isNotFound(err)) return { kind: "none" };
      if (isRevoked(err)) {
        return { kind: "unknown", reasonCode: Reason.REVOKED_NODE_OPERATOR_PATH };
      }
      return { kind: "unknown", reasonCode: Reason.ADMISSION_LOOKUP_UNKNOWN };
    }
    const result = this.#grantResult(s1Grant, binding);
    return result.kind === "granted"
      ? { kind: "granted", grant: result.grant }
      : { kind: "unknown", reasonCode: result.reasonCode };
  }

  async #postAdmission(request) {
    const mapped = mapAdmissionRequestToS1(request);
    this.droppedFields = mapped.droppedFields;
    const s1Grant = await this.#client.requestAdmission(
      request.binding.deliveryId, request.binding.attemptId, mapped.flat);
    return this.#grantResult(s1Grant, request.binding);
  }

  /** AdmissionClient port. Definite denial vs unknown is exact (§4.3). */
  async requestAdmission(request) {
    const commandId = request.binding.commandId;
    try {
      const result = await this.#postAdmission(request);
      if (result.kind !== "granted") {
        this.holds.set(commandId, { code: result.reasonCode });
      }
      return result;
    } catch (err) {
      if (DEFINITE_ADMISSION_DENIALS.has(err?.code)) {
        this.holds.set(commandId, {
          code: `admission_denied:${err.code}`,
          dispositionState: Disposition.DENIED,
        });
        return { kind: "denied", reasonCode: err.code };
      }
      if (isRevoked(err)) {
        // Guard denial proves nothing about an earlier grant; the
        // attempt holds for the operator path, never denied-settled.
        this.holds.set(commandId, { code: Reason.REVOKED_NODE_OPERATOR_PATH });
        return { kind: "unknown", reasonCode: Reason.REVOKED_NODE_OPERATOR_PATH };
      }
      if (!isOutcomeUnknown(err)) {
        this.holds.set(commandId, { code: err?.code ?? "admission_unknown" });
        return { kind: "unknown", reasonCode: err?.code ?? "admission_unknown" };
      }
      // Response lost: historical lookup first (contract §7).
      const lookup = await this.lookupGrant(request.binding);
      if (lookup.kind === "granted") return { kind: "granted", grant: lookup.grant };
      if (lookup.kind === "unknown") {
        this.holds.set(commandId, { code: lookup.reasonCode });
        return { kind: "unknown", reasonCode: lookup.reasonCode };
      }
      // Proven none for this exact command: one same-command resume.
      // The server replay-or-conflict CAS makes this idempotent; it
      // never mints a new command or a second grant identity.
      try {
        return await this.#postAdmission(request);
      } catch (retryErr) {
        if (DEFINITE_ADMISSION_DENIALS.has(retryErr?.code)) {
          this.holds.set(commandId, {
            code: `admission_denied:${retryErr.code}`,
            dispositionState: Disposition.DENIED,
          });
          return { kind: "denied", reasonCode: retryErr.code };
        }
        const code = isRevoked(retryErr)
          ? Reason.REVOKED_NODE_OPERATOR_PATH : "admission_outcome_unknown";
        this.holds.set(commandId, { code });
        return { kind: "unknown", reasonCode: code };
      }
    }
  }

  /**
   * Fresh current-permission recheck (contract §5): historical
   * lookup evaluated now, exact admission/binding match, bounded
   * clock skew. Throws with a reason code on unknown; the gate
   * treats any throw as fail-closed.
   */
  async recheckInjectPermission(request) {
    const lookup = await this.lookupGrant(request.binding);
    if (lookup.kind !== "granted") {
      const err = new Error(
        lookup.kind === "none"
          ? "inject_permission_unknown" : lookup.reasonCode);
      err.code = err.message;
      throw err;
    }
    if (lookup.grant.admissionId !== request.admissionId) {
      const err = new Error("inject_permission_binding_mismatch");
      err.code = err.message;
      throw err;
    }
    const permission = lookup.grant.injectPermission;
    if (Math.abs(this.#now() - permission.checkedAtMs) > this.#maxClockSkewMs) {
      const err = new Error("inject_permission_clock_skew");
      err.code = err.message;
      throw err;
    }
    return permission;
  }

  /** Wrapper final gate: last await before consume + send (§5). */
  async finalPermission(binding, admissionId) {
    let permission;
    try {
      permission = await this.recheckInjectPermission({
        binding, admissionId, journalAnchor: null,
      });
    } catch (err) {
      return { ok: false, code: err?.code ?? "inject_permission_unknown" };
    }
    const verdict = this.#evaluatePermission(permission, this.#now(), 1);
    if (!verdict.ok) return { ok: false, code: verdict.reasonCode };
    return { ok: true, validUntilMs: verdict.validUntilMs };
  }
}

export class S1CanonicalConfirmer {
  #client;
  #store;
  #providerSessionRef;
  #now;
  #deferNotBeforeMs;
  holds = new Map();

  constructor({ client, store, providerSessionRef, now, deferNotBeforeMs = 30_000 }) {
    this.#client = client;
    this.#store = store;
    this.#providerSessionRef = providerSessionRef;
    this.#now = now;
    this.#deferNotBeforeMs = deferNotBeforeMs;
  }

  holdFor(commandId) {
    return this.holds.get(commandId) ?? null;
  }

  #hold(commandId, code, extra = {}) {
    this.holds.set(commandId, { code, ...extra });
    return "unknown";
  }

  // G6: evidence thread ref is the mode fixed pre-claim and
  // persisted in the store (registration.providerThreadRef in
  // hash-bound mode, null by design otherwise) — never a local
  // config guess made after a real submit.
  #evidenceThreadRef(binding) {
    const context = this.#store.evidenceContext();
    if (!context || context.registrationId !== binding.registrationId) {
      return undefined;
    }
    return context.evidenceThreadRef;
  }

  /**
   * G1/G2 branch: defer/confirm before any evidence mapping.
   * Response loss replays the identical body once (server dedupe
   * on the idempotency record); conflict/mismatch holds
   * canonical_pending with no ACK. Bodies are deterministic, so
   * canonical resume after restart replays the same request.
   */
  async #confirmNonEvidence(request) {
    const commandId = request.binding.commandId;
    const binding = {
      deliveryId: request.binding.deliveryId,
      attemptId: request.binding.attemptId,
      commandId,
      registrationId: request.binding.registrationId,
      claimLeaseId: request.binding.claimLeaseId,
    };
    const reasonCode = String(
      request.reasonCode ?? request.outcome ?? request.disposition)
      .replace(/[^a-z0-9_]/g, "_").slice(0, 64);
    let built;
    let dispositionState;
    let call;
    let validate;
    if (request.disposition === "deferred") {
      dispositionState = Disposition.DEFERRED;
      const reason = /quota|exhausted/.test(reasonCode) ? "quota"
        : /busy|hidden_waiting|approval/.test(reasonCode) ? "busy"
        : "not_ready";
      built = buildDeferRequest(binding, {
        reason,
        notBeforeMs: this.#deferNotBeforeMs,
        // Deferred + waiting_before_accept is the zero-send proof.
        provenNotSubmitted: request.outcome === "waiting_before_accept",
        outcome: request.outcome,
        reasonCode,
      });
      call = (body) => this.#client.deferAttempt(
        binding.deliveryId, binding.attemptId, body);
      validate = (result) => validateDeferResult(binding, result);
    } else {
      const disposition =
        request.disposition === "aborted_before_effect"
          ? "aborted_before_effect"
        : request.disposition === "reconciled_not_injected"
          ? "proven_not_submitted"
        : "denied";
      dispositionState = disposition === "denied"
        ? Disposition.DENIED : Disposition.PROVEN_NOT_SUBMITTED;
      built = buildDispositionConfirm(binding, { disposition, reasonCode });
      call = (body) => this.#client.confirmDisposition(
        binding.deliveryId, binding.attemptId, body);
      validate = (result) =>
        validateDispositionConfirm(binding, disposition, result);
    }
    if (!built.ok) {
      return this.#hold(commandId, built.code, { dispositionState });
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await call(built.body);
        const verdict = validate(result);
        if (!verdict.ok) {
          return this.#hold(commandId, verdict.code, { dispositionState });
        }
        this.holds.delete(commandId);
        return "canonical";
      } catch (err) {
        if (isOutcomeUnknown(err) && attempt === 0) continue;
        const code = isRevoked(err)
          ? Reason.REVOKED_NODE_OPERATOR_PATH
          : isOutcomeUnknown(err)
            ? "disposition_confirm_outcome_unknown"
            : err?.code ?? "disposition_confirm_unknown";
        return this.#hold(commandId, code, { dispositionState });
      }
    }
    return this.#hold(
      commandId, "disposition_confirm_outcome_unknown", { dispositionState });
  }

  /** CanonicalConfirmer port: 'canonical' only on validated proof. */
  async confirm(request) {
    const commandId = request.binding.commandId;
    // G1/G2 first: deferred -> defer; aborted / proven-not-
    // submitted / admission-denied (no admissionId) -> confirm.
    // Evidence kinds keep the evidence path below.
    if (request.disposition === "deferred" ||
        request.disposition === "aborted_before_effect" ||
        request.disposition === "reconciled_not_injected" ||
        (request.disposition === "failed_before_effect" &&
          !request.admissionId)) {
      return this.#confirmNonEvidence(request);
    }
    const evidenceThreadRef = this.#evidenceThreadRef(request.binding);
    if (evidenceThreadRef === undefined) {
      return this.#hold(commandId, "evidence_context_missing", {
        evidencePending: true,
      });
    }
    const retainedId = request.evidenceId ?? `ev:${commandId}`;
    const retained = this.#store.evidenceFor(retainedId);
    const mapped = mapDispositionToEvidence(request, {
      providerSessionRef: this.#providerSessionRef,
      providerThreadRef: evidenceThreadRef,
      // observedAt is minted once and retained; replay is identical.
      observedAtIso: retained?.evidence.observedAt ??
        new Date(this.#now()).toISOString(),
    });
    if (!mapped.ok) {
      return this.#hold(commandId, mapped.reasonCode, {
        evidencePending: true,
      });
    }
    let record;
    try {
      const result = this.#store.retainEvidence(mapped.evidence);
      if (!result.ok) {
        return this.#hold(commandId, "evidence_conflict", { evidencePending: true });
      }
      record = result.record;
    } catch {
      return this.#hold(commandId, "composition_state_unwritable", { evidencePending: true });
    }
    const evidence = record.evidence;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const result = await this.#client.submitEvidence(
          request.binding.deliveryId, request.binding.attemptId, evidence);
        const invalid = validateEvidenceResult(result, evidence, request.binding);
        if (invalid) {
          return this.#hold(commandId, invalid, { evidencePending: true });
        }
        this.holds.delete(commandId);
        return "canonical";
      } catch (err) {
        if (isOutcomeUnknown(err) && attempt === 0) {
          // One byte-identical replay of the retained payload: the
          // server dedupes on evidenceId + payload hash (§4.7).
          continue;
        }
        const code = isRevoked(err)
          ? Reason.REVOKED_NODE_OPERATOR_PATH
          : isOutcomeUnknown(err)
            ? "evidence_outcome_unknown"
            : err?.code ?? "evidence_unknown";
        return this.#hold(commandId, code, { evidencePending: true });
      }
    }
    return this.#hold(commandId, "evidence_outcome_unknown", { evidencePending: true });
  }
}
