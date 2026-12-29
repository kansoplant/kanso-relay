// Rehearsal wiring adapters (L3 fault matrix, ADR-0039). Test-only:
// nothing under src/ imports this file, and no production entrypoint
// exists yet. These adapters are the explicit composition decisions
// the three reviewed slices left open; each one fails closed instead
// of inventing a field, a grant or an evidence kind.
//
// Decisions encoded here (see ADR-0039 for rationale + open items):
//  1. ONE permit authority. The journal SubmitPermit (minted only
//     after inject_started fsync) is the only grant. The wrapper's
//     inspect/consume port delegates to it at the wrapper's consume
//     point (after wrapper preflight, immediately before
//     sendIfLoaded); the reference SidecarPermitAuthority is reused
//     for lane serialization + same-command guard only, its
//     issuePermit/replacement path is never used, and this adapter's
//     own issuePermit refuses. No second independent grant exists.
//  2. S1 grant -> journal grant mapping is explicit, field by field,
//     with provenance. Fields S1 does not return (messageId,
//     registrationGeneration, accountHomeIdentity) are taken from
//     the local binding/registration context and marked as such --
//     the exact-binding check for those fields is therefore
//     tautological until the server binds them (open decision).
//     Missing/mismatched server-bound fields hold, never fabricate.
//  3. Canonical disposition -> S1 evidence kind mapping is a table;
//     unmappable dispositions (deferred, aborted_before_effect,
//     admission-denied without an admissionId) HOLD: confirm returns
//     unknown, the attempt stays canonical_pending, no ACK.
//  4. Wrapper outcome -> journal route outcome mapping is a table;
//     `submitted` alone is ambiguous, never delivered_evidence.
import { Code, Outcome } from "../../src/codex-b/contract.mjs";
export {
  attemptDigestBindingFor, evidencePayloadHashFor,
  serverDeliveryBindingDigestFor, sha256DigestOf,
  validateAttemptDigestBinding,
} from "./digests.mjs";
import { sha256DigestOf, validateAttemptDigestBinding } from "./digests.mjs";
import {
  SidecarPermitAuthority,
  bindingFingerprint as wrapperBindingFingerprint,
  permitBinding,
} from "../../src/codex-b/permit-authority.mjs";

const HEX_DIGEST = /^[0-9a-f]{64}$/;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function parseIsoMs(value) {
  if (!isNonEmptyString(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** Deterministic per-attempt ids: derived, never reminted on retry. */
export function correlationIdFor(commandId) {
  return `corr:${commandId}`;
}
export function evidenceIdFor(commandId) {
  return `ev:${commandId}`;
}
// ------------------------------------------------------------------
// 1. One permit authority: journal permit behind the wrapper port.
// ------------------------------------------------------------------
export class JournalPermitAuthority {
  #lane = new SidecarPermitAuthority();
  #bound = new Map();
  #now;

  constructor({ now = () => Date.now() } = {}) {
    this.#now = now;
  }

  /**
   * Register the one journal permit for this submit and return the
   * permitId the wrapper will present. The id is derived from the
   * durable inject_started record, so the same permit always maps to
   * the same id and a different permit can never reuse it.
   */
  bindJournalPermit({ permit, attemptBinding, wrapperBinding, finalGate }) {
    const permitId =
      `journal-permit:${permit.facts.commandId}:${permit.facts.injectStartedSeq}`;
    const existing = this.#bound.get(permitId);
    if (existing && existing.permit !== permit) {
      throw new TypeError(`permit id already bound: ${permitId}`);
    }
    this.#bound.set(permitId, {
      permit,
      attemptBinding,
      wrapperFingerprint: wrapperBindingFingerprint(wrapperBinding),
      finalGate,
      finalPermissionValidUntilMs: null,
    });
    return permitId;
  }

  /** Issuance is the journal's alone; replacement is disabled here. */
  issuePermit() {
    return { ok: false, code: Code.PERMIT_REPLACEMENT_FORBIDDEN };
  }

  #entry(permitId, binding) {
    const entry = this.#bound.get(permitId);
    if (!entry) return { ok: false, code: Code.PERMIT_UNKNOWN };
    if (wrapperBindingFingerprint(binding) !== entry.wrapperFingerprint) {
      return { ok: false, code: Code.PERMIT_BINDING_MISMATCH };
    }
    return { ok: true, entry };
  }

  /** Non-consuming check, before wrapper preflight. */
  inspectPermit({ permitId, binding } = {}) {
    const check = this.#entry(permitId, binding);
    if (!check.ok) return check;
    if (check.entry.permit.isConsumed) {
      return { ok: false, code: Code.PERMIT_CONSUMED };
    }
    if (this.#now() >= check.entry.permit.facts.validUntilMs) {
      return { ok: false, code: "submit_permit_expired" };
    }
    return { ok: true };
  }

  /**
   * I-01: after wrapper awaits, fetch fresh exact-bound permission.
   * The returned deadline is rechecked synchronously by wrapper and
   * again in consumePermit; no await follows this gate in wrapper.
   */
  async finalGate({ permitId, binding } = {}) {
    const check = this.#entry(permitId, binding);
    if (!check.ok) return check;
    if (typeof check.entry.finalGate !== "function") {
      return { ok: false, code: "inject_permission_unknown" };
    }
    const gate = await check.entry.finalGate();
    if (!gate?.ok) return gate ?? { ok: false, code: "inject_permission_unknown" };
    check.entry.finalPermissionValidUntilMs = gate.validUntilMs;
    return gate;
  }

  /**
   * The consume point: delegate to the journal permit, synchronously,
   * immediately before sendIfLoaded. Its throw becomes { ok: false }
   * so the wrapper refuses proven-not-submitted instead of the
   * sidecar recording a false in_doubt (fault matrix F-07c).
   */
  consumePermit({ permitId, binding } = {}) {
    const check = this.#entry(permitId, binding);
    if (!check.ok) return check;
    if (!Number.isFinite(check.entry.finalPermissionValidUntilMs) ||
        this.#now() >= check.entry.finalPermissionValidUntilMs) {
      return { ok: false, code: "inject_permission_expired" };
    }
    try {
      check.entry.permit.consume(check.entry.attemptBinding, this.#now());
    } catch (error) {
      return { ok: false, code: error?.code ?? Code.PERMIT_UNKNOWN };
    }
    return { ok: true };
  }

  /** Lane + same-command guard, reused from the reference authority. */
  runSubmit(args) {
    return this.#lane.runSubmit(args);
  }
}

// ------------------------------------------------------------------
// 2. S1 <-> journal grant / request / permission mapping.
// ------------------------------------------------------------------

/** Journal AdmissionRequest -> S1 flat admission request. */
export function mapAdmissionRequestToS1(request) {
  const b = request.binding;
  return {
    flat: {
      commandId: b.commandId,
      registrationId: b.registrationId,
      sessionGeneration: b.sessionGeneration,
      routeEpoch: b.routeEpoch,
      leaseId: b.claimLeaseId,
      payloadDigest: SHA256_DIGEST.test(b.payloadDigest)
        ? b.payloadDigest.slice("sha256:".length)
        : b.payloadDigest,
      capabilityVersion: b.capabilityVersion,
    },
    // journalAnchor has no S1 field: continuity is unregistered
    // server-side (F-04 gap), recorded here instead of dropped silently.
    droppedFields: ["journalAnchor"],
  };
}

/** S1 injectPermission (ISO) -> journal injectPermission (epoch ms). */
export function mapS1Permission(permission) {
  const malformed = { ok: false, reasonCode: "admission_grant_malformed" };
  if (!permission || typeof permission !== "object") return malformed;
  if (typeof permission.allowed !== "boolean") return malformed;
  const checkedAtMs = parseIsoMs(permission.checkedAt);
  if (checkedAtMs === null) return malformed;
  const denialCode = permission.denialCode ?? null;
  if (denialCode !== null && !isNonEmptyString(denialCode)) return malformed;
  let validUntilMs = null;
  if (permission.validUntil !== null && permission.validUntil !== undefined) {
    validUntilMs = parseIsoMs(permission.validUntil);
    if (validUntilMs === null) return malformed;
  }
  if (permission.allowed && (validUntilMs === null || denialCode !== null)) {
    return malformed;
  }
  if (!permission.allowed && denialCode === null) return malformed;
  return {
    ok: true,
    permission: {
      allowed: permission.allowed, checkedAtMs, validUntilMs, denialCode,
    },
  };
}

const S1_BINDING_FIELDS = [
  "recipientAgentId", "deliveryId", "attemptId", "attemptNo", "nodeId",
  "registrationId", "sessionGeneration", "routeEpoch", "leaseId",
  "commandId", "payloadDigest", "capabilityVersion",
];
const S1_GRANT_FIELDS = [
  "admissionId", "evidenceState", "admittedAt", "binding",
  "idempotentReplay", "injectPermission",
];
// [S1 field, journal projection field] pairs the server must bind.
const SERVER_BOUND_PAIRS = [
  ["recipientAgentId", "recipientId"],
  ["deliveryId", "deliveryId"],
  ["attemptId", "attemptId"],
  ["attemptNo", "attemptNo"],
  ["nodeId", "nodeId"],
  ["registrationId", "registrationId"],
  ["sessionGeneration", "sessionGeneration"],
  ["routeEpoch", "routeEpoch"],
  ["leaseId", "claimLeaseId"],
  ["commandId", "commandId"],
  ["capabilityVersion", "capabilityVersion"],
];

/**
 * S1 AdmissionGrant -> journal AdmissionGrant (15-field canonical
 * projection), or a fail-closed hold. `context` is the local
 * { binding, registration } the attempt was journaled with; fields
 * sourced from it are marked in `provenance` and are NOT server
 * proof. Any missing/mismatched server-bound field holds.
 */
export function mapS1GrantToJournalGrant(s1Grant, context) {
  const malformed = { ok: false, reasonCode: "admission_grant_malformed" };
  const { binding, registration } = context ?? {};
  if (!s1Grant || typeof s1Grant !== "object" || !binding || !registration) {
    return malformed;
  }
  const admittedAtMs = parseIsoMs(s1Grant.admittedAt);
  const permission = mapS1Permission(s1Grant.injectPermission);
  if (!isNonEmptyString(s1Grant.admissionId) || admittedAtMs === null ||
      typeof s1Grant.idempotentReplay !== "boolean" ||
      !isNonEmptyString(s1Grant.evidenceState) || !permission.ok ||
      !s1Grant.binding || typeof s1Grant.binding !== "object") {
    return malformed;
  }
  const mismatches = [];
  for (const [s1Field, journalField] of SERVER_BOUND_PAIRS) {
    if (s1Grant.binding[s1Field] !== binding[journalField]) {
      mismatches.push(journalField);
    }
  }
  const s1Digest = s1Grant.binding.payloadDigest;
  if (!HEX_DIGEST.test(s1Digest ?? "") ||
      `sha256:${s1Digest}` !== binding.payloadDigest) {
    mismatches.push("payloadDigest");
  }
  const unknown = [
    ...Object.keys(s1Grant.binding).filter(
      (key) => !S1_BINDING_FIELDS.includes(key)),
    ...Object.keys(s1Grant).filter((key) => !S1_GRANT_FIELDS.includes(key)),
  ].sort();
  mismatches.push(...unknown.map((key) => key.slice(0, 64)));
  if (mismatches.length > 0) {
    return {
      ok: false,
      reasonCode: `admission_grant_binding_mismatch:${mismatches.join(",")}`,
    };
  }
  // Fields S1 does not return: local context only, marked as such.
  const contextFields = {
    messageId: binding.messageId,
    registrationGeneration: registration.registrationGeneration,
    accountHomeIdentity: registration.accountHomeIdentity,
  };
  const contextMissing = Object.entries(contextFields)
    .filter(([field, value]) =>
      value === undefined || value === null || value === "" ||
      value !== binding[field])
    .map(([field]) => field);
  if (contextMissing.length > 0) {
    return {
      ok: false,
      reasonCode: `admission_grant_context_missing:${contextMissing.join(",")}`,
    };
  }
  const provenance = {
    recipientId: "s1_grant_renamed:recipientAgentId",
    claimLeaseId: "s1_grant_renamed:leaseId",
    payloadDigest: "s1_server_delivery_binding_digest",
    messageId: "local_binding_context",
    registrationGeneration: "local_registration_context",
    accountHomeIdentity: "local_registration_context",
  };
  for (const [, journalField] of SERVER_BOUND_PAIRS) {
    provenance[journalField] ??= "s1_grant";
  }
  return {
    ok: true,
    provenance,
    grant: {
      admissionId: s1Grant.admissionId,
      admittedAtMs,
      idempotentReplay: s1Grant.idempotentReplay,
      binding: {
        recipientId: s1Grant.binding.recipientAgentId,
        messageId: contextFields.messageId,
        deliveryId: s1Grant.binding.deliveryId,
        attemptId: s1Grant.binding.attemptId,
        attemptNo: s1Grant.binding.attemptNo,
        nodeId: s1Grant.binding.nodeId,
        registrationId: s1Grant.binding.registrationId,
        registrationGeneration: contextFields.registrationGeneration,
        sessionGeneration: s1Grant.binding.sessionGeneration,
        routeEpoch: s1Grant.binding.routeEpoch,
        claimLeaseId: s1Grant.binding.leaseId,
        commandId: s1Grant.binding.commandId,
        payloadDigest: `sha256:${s1Digest}`,
        capabilityVersion: s1Grant.binding.capabilityVersion,
        accountHomeIdentity: contextFields.accountHomeIdentity,
      },
      injectPermission: permission.permission,
    },
  };
}

// ------------------------------------------------------------------
// 3. Canonical disposition -> S1 evidence kind. Unmappable holds.
// ------------------------------------------------------------------
function outcomeDetailCode(request) {
  const raw = request.reasonCode ?? request.outcome ?? request.disposition;
  return String(raw).replace(/[^a-z0-9_]/g, "_").slice(0, 64);
}

/**
 * Map one CanonicalConfirmationRequest to an S1 EvidenceRequest, or
 * hold. `context.providerSessionRef` is local composition context
 * (the confirm request does not carry it; open decision).
 * providerThreadRef stays null: the journal contract forbids sending
 * it, even though S1 evidence accepts one (open decision).
 */
export function mapDispositionToEvidence(request, context = {}) {
  const hold = (reasonCode) => ({ ok: false, hold: true, reasonCode });
  const { disposition, admissionId, evidenceId, binding } = request;
  let kind;
  let sideEffect;
  switch (disposition) {
    case "delivered":
      if (!isNonEmptyString(evidenceId)) {
        return hold("canonical_evidence_id_missing");
      }
      kind = "accepted_to_session";
      sideEffect = "accepted";
      break;
    case "failed_before_effect":
      if (!isNonEmptyString(admissionId)) {
        return hold("canonical_admission_id_missing");
      }
      kind = request.outcome === "failed_before_effect"
        ? "failed_definite" : "refused_before_inject";
      sideEffect = "none";
      break;
    case "reconciled_not_injected":
      if (!isNonEmptyString(admissionId)) {
        return hold("canonical_admission_id_missing");
      }
      kind = "refused_before_inject";
      sideEffect = "none";
      break;
    default:
      // deferred / aborted_before_effect have no S1 evidence kind;
      // forcing refused_before_inject would corrupt retry semantics.
      return hold(`canonical_disposition_unmappable:${disposition}`);
  }
  if (!isNonEmptyString(context.providerSessionRef)) {
    return hold("canonical_provider_session_ref_missing");
  }
  if (!SHA256_DIGEST.test(binding.payloadDigest)) {
    return hold("canonical_payload_digest_format");
  }
  return {
    ok: true,
    evidence: {
      evidenceId: evidenceId ?? evidenceIdFor(binding.commandId),
      kind,
      admissionId,
      commandId: binding.commandId,
      registrationId: binding.registrationId,
      sessionGeneration: binding.sessionGeneration,
      routeEpoch: binding.routeEpoch,
      providerKind: "codex",
      providerSessionRef: context.providerSessionRef,
      providerThreadRef: null,
      accountHomeIdentity: binding.accountHomeIdentity,
      payloadDigest: binding.payloadDigest.slice("sha256:".length),
      observedAt: context.observedAtIso ?? null,
      outcomeDetailCode: outcomeDetailCode(request),
      sideEffect,
    },
  };
}

// ------------------------------------------------------------------
// 4. Wrapper observation -> journal route outcome.
// ------------------------------------------------------------------
export function mapWrapperObservation(observation) {
  const code = observation?.code ?? "unknown_wrapper_outcome";
  switch (observation?.outcome) {
    case Outcome.DELIVERED:
      if (!isNonEmptyString(observation.evidence?.evidenceId)) {
        return { outcome: "ambiguous", reasonCode: Code.RECEIPT_MISSING };
      }
      return {
        outcome: "delivered_evidence",
        evidenceId: observation.evidence.evidenceId,
        receiptRef: observation.receipt?.eventId ?? null,
      };
    case Outcome.SUBMITTED:
      // Submitted is not delivered: without an exact receipt this is
      // ambiguous, never delivered_evidence.
      return { outcome: "ambiguous", reasonCode: "submitted_without_receipt" };
    case Outcome.IN_DOUBT:
      return { outcome: "ambiguous", reasonCode: code };
    case Outcome.WAITING:
      return observation.provenNotSubmitted
        ? { outcome: "waiting_before_accept", reasonCode: code }
        : { outcome: "ambiguous", reasonCode: code };
    case Outcome.REFUSED:
    case Outcome.RETRY:
      // Proven not submitted (incl. transient retry): the attempt is
      // finished before effect; reinjecting it is never allowed, a
      // new attempt is the server's decision.
      return observation.provenNotSubmitted
        ? { outcome: "refused_before_accept", reasonCode: code }
        : { outcome: "ambiguous", reasonCode: code };
    default:
      return { outcome: "protocol_mismatch", reasonCode: code };
  }
}

// ------------------------------------------------------------------
// Route adapter: journal SubmitRoute over wrapper + MockCodexSeam.
// ------------------------------------------------------------------

/**
 * Journal registration+binding+Pool lease -> wrapper registration.
 * generation := registrationGeneration (sessionGeneration has no
 * wrapper field; open decision). homeIdentity := homeIdentityLocal.
 * Model/policy/home paths are local composition config the journal
 * registration does not carry yet (open decision).
 */
export function wrapperRegistrationFor({
  registration, poolLease, localConfig,
}) {
  return {
    recipientId: registration.recipientId,
    generation: registration.registrationGeneration,
    provider: "codex",
    threadId: registration.providerThreadRef,
    homeBareName: localConfig.homeBareName,
    homeIdentity: registration.homeIdentityLocal,
    homeRealPath: localConfig.homeRealPath,
    workspaceCwd: localConfig.workspaceCwd,
    poolLease: {
      leaseId: poolLease.poolLeaseRef,
      epoch: poolLease.fencingEpoch,
      expiresAt: poolLease.expiresAtMs,
    },
    model: localConfig.model,
    allowedModels: [...localConfig.allowedModels],
    policy: { ...localConfig.policy },
  };
}

export function wrapperDeliveryFor(binding, payload) {
  return {
    messageId: binding.messageId,
    attemptId: binding.attemptId,
    commandId: binding.commandId,
    correlationId: correlationIdFor(binding.commandId),
    evidenceId: evidenceIdFor(binding.commandId),
    recipientId: binding.recipientId,
    generation: binding.registrationGeneration,
    payload,
    payloadDigest: sha256DigestOf(payload),
  };
}

export class WrapperSubmitRoute {
  constructor({
    wrapper, authority, journal, registration,
    payloadFor, poolLeaseFor, localConfig, digestBindingFor,
    finalPermissionFor,
  }) {
    this.wrapper = wrapper;
    this.authority = authority;
    this.journal = journal;
    this.registration = registration;
    this.payloadFor = payloadFor;
    this.poolLeaseFor = poolLeaseFor;
    this.localConfig = localConfig;
    this.digestBindingFor = digestBindingFor;
    this.finalPermissionFor = finalPermissionFor;
    this.observations = [];
    this.invariantChecks = [];
    this.lastBeforeRollout = null;
  }

  #shapes(binding) {
    const poolLease = this.poolLeaseFor(binding);
    return {
      poolLease,
      registration: wrapperRegistrationFor({
        registration: this.registration, poolLease,
        localConfig: this.localConfig,
      }),
      delivery: wrapperDeliveryFor(binding, this.payloadFor(binding)),
    };
  }

  async submit(permit, binding) {
    const records = this.journal.allRecords;
    const last = records[records.length - 1];
    this.invariantChecks.push({
      lastTransition: last?.transition ?? null,
      injectStartedSeq: permit.facts.injectStartedSeq,
      lastSeq: this.journal.lastSeq,
      anchorLastSeq: this.journal.continuityAnchor.lastSeq,
    });
    if (last?.transition !== "inject_started" ||
        last.seq !== permit.facts.injectStartedSeq ||
        this.journal.continuityAnchor.lastSeq !== this.journal.lastSeq) {
      return { outcome: "ambiguous", reasonCode: "inject_started_not_durable" };
    }
    const { poolLease, registration, delivery } = this.#shapes(binding);
    const payload = this.payloadFor(binding);
    const digestBinding = this.digestBindingFor?.(binding, payload);
    if (!validateAttemptDigestBinding(binding, payload, digestBinding) ||
        delivery.payloadDigest !== digestBinding.submittedContentDigest) {
      return { outcome: "refused_before_accept", reasonCode: "payload_digest_mismatch" };
    }
    this.lastDigestBinding = digestBinding;
    if (poolLease.poolLeaseRef !== permit.facts.poolLeaseRef ||
        poolLease.fencingEpoch !== permit.facts.poolFencingEpoch) {
      return { outcome: "refused_before_accept", reasonCode: "pool_lease_mismatch" };
    }
    const permitId = this.authority.bindJournalPermit({
      permit,
      attemptBinding: binding,
      wrapperBinding: permitBinding(registration, delivery),
      finalGate: () => this.finalPermissionFor(binding, permit),
    });
    const submitted = await this.wrapper.submit({
      registration, delivery, permitId,
    });
    this.observations.push(submitted);
    if (submitted.beforeRollout) {
      this.lastBeforeRollout = submitted.beforeRollout;
    }
    if (submitted.outcome !== Outcome.SUBMITTED) {
      return mapWrapperObservation(submitted);
    }
    const receipt = await this.wrapper.observe({
      registration, delivery, beforeRollout: submitted.beforeRollout,
    });
    this.observations.push(receipt);
    return mapWrapperObservation(receipt);
  }

  /** Late exact-receipt observation for reconcile; never sends. */
  async observeReceipt(binding) {
    const { registration, delivery } = this.#shapes(binding);
    const observation = await this.wrapper.observe({
      registration, delivery, beforeRollout: this.lastBeforeRollout,
    });
    this.observations.push(observation);
    return observation;
  }
}
