// Production S1 <-> journal mapping (contract §2/§4). Promoted from
// the ADR-0039 rehearsal adapters: same field-by-field decisions, now
// owned by src/. Every mapping fails closed instead of inventing a
// field, a grant or an evidence kind. Fields S1 does not return are
// sourced from local binding/registration context and marked in
// `provenance`; they are never presented as server proof (gap G5).
import { createHash } from "node:crypto";
import { evidenceIdFor } from "./disposition.mjs";

const HEX_DIGEST = /^[0-9a-f]{64}$/;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;
const parseIsoMs = (v) => {
  if (!isNonEmptyString(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
};
const sha256Hex = (v) => createHash("sha256").update(v).digest("hex");

export function sha256DigestOf(text) {
  return `sha256:${sha256Hex(text)}`;
}

/** Exact S1 evidencePayloadHash construction, observedAt included. */
export function evidencePayloadHashFor(evidence) {
  return sha256Hex(JSON.stringify([
    evidence.kind, evidence.admissionId, evidence.commandId,
    evidence.registrationId, evidence.sessionGeneration,
    evidence.routeEpoch, evidence.providerKind,
    sha256Hex(evidence.providerSessionRef),
    evidence.providerThreadRef ? sha256Hex(evidence.providerThreadRef) : null,
    sha256Hex(evidence.accountHomeIdentity), evidence.payloadDigest,
    evidence.observedAt ?? null, evidence.outcomeDetailCode,
    evidence.sideEffect,
  ]));
}

/** AttemptDigestBinding v1: links the two distinct digests (§1.7). */
export function attemptDigestBindingFor(binding, payload) {
  return Object.freeze({
    schemaVersion: 1,
    recipientId: binding.recipientId,
    messageId: binding.messageId,
    deliveryId: binding.deliveryId,
    attemptId: binding.attemptId,
    commandId: binding.commandId,
    serverDeliveryBindingDigest: binding.payloadDigest.replace(/^sha256:/, ""),
    submittedContentDigest: sha256DigestOf(payload),
  });
}
export function validateAttemptDigestBinding(binding, payload, digestBinding) {
  if (!digestBinding || digestBinding.schemaVersion !== 1) return false;
  return digestBinding.recipientId === binding.recipientId &&
    digestBinding.messageId === binding.messageId &&
    digestBinding.deliveryId === binding.deliveryId &&
    digestBinding.attemptId === binding.attemptId &&
    digestBinding.commandId === binding.commandId &&
    HEX_DIGEST.test(digestBinding.serverDeliveryBindingDigest ?? "") &&
    `sha256:${digestBinding.serverDeliveryBindingDigest}` === binding.payloadDigest &&
    digestBinding.submittedContentDigest === sha256DigestOf(payload);
}

/** Journal AdmissionRequest -> S1 flat admission request. */
export function mapAdmissionRequestToS1(request) {
  const b = request.binding;
  const anchor = request.journalAnchor;
  return {
    flat: {
      commandId: b.commandId,
      registrationId: b.registrationId,
      sessionGeneration: b.sessionGeneration,
      routeEpoch: b.routeEpoch,
      leaseId: b.claimLeaseId,
      payloadDigest: SHA256_DIGEST.test(b.payloadDigest)
        ? b.payloadDigest.slice("sha256:".length) : b.payloadDigest,
      capabilityVersion: b.capabilityVersion,
      // G3: admission carries/updates the journal continuity
      // anchor in the grant transaction (monotonic server-side).
      journalAnchor: anchor ? {
        journalId: anchor.journalId,
        lastSeq: anchor.lastSeq,
        lastHash: anchor.lastHash,
      } : null,
    },
    droppedFields: [],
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
    permission: { allowed: permission.allowed, checkedAtMs, validUntilMs, denialCode },
  };
}

const S1_BINDING_FIELDS = [
  "recipientAgentId", "deliveryId", "attemptId", "attemptNo", "nodeId",
  "registrationId", "sessionGeneration", "routeEpoch", "leaseId",
  "commandId", "payloadDigest", "capabilityVersion",
  // G5 server-bound provenance (gate-closure plan PR1.4).
  "messageId", "registrationGeneration", "accountHomeIdentityHash",
  "providerThreadRefHash",
];
const S1_GRANT_FIELDS = [
  "admissionId", "evidenceState", "admittedAt", "binding",
  "idempotentReplay", "injectPermission",
];
const SERVER_BOUND_PAIRS = [
  ["recipientAgentId", "recipientId"], ["deliveryId", "deliveryId"],
  ["attemptId", "attemptId"], ["attemptNo", "attemptNo"],
  ["nodeId", "nodeId"], ["registrationId", "registrationId"],
  ["sessionGeneration", "sessionGeneration"], ["routeEpoch", "routeEpoch"],
  ["leaseId", "claimLeaseId"], ["commandId", "commandId"],
  ["capabilityVersion", "capabilityVersion"],
];

/**
 * S1 AdmissionGrant -> journal AdmissionGrant, or a fail-closed hold.
 * `context` is the local {binding, registration}; unknown fields in
 * the grant are mismatches, never ignored.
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
    ...Object.keys(s1Grant.binding).filter((k) => !S1_BINDING_FIELDS.includes(k)),
    ...Object.keys(s1Grant).filter((k) => !S1_GRANT_FIELDS.includes(k)),
  ].sort();
  mismatches.push(...unknown.map((k) => k.slice(0, 64)));
  if (mismatches.length > 0) {
    return { ok: false, reasonCode: `admission_grant_binding_mismatch:${mismatches.join(",")}` };
  }
  // G5: message/generation/home-hash/thread-hash are server-bound
  // on the grant; absent or mismatched holds — the daemon no
  // longer falls back to local context for these fields.
  const gb = s1Grant.binding;
  const provenanceMismatches = [];
  if (gb.messageId !== binding.messageId) provenanceMismatches.push("messageId");
  if (gb.registrationGeneration !== registration.registrationGeneration ||
      gb.registrationGeneration !== binding.registrationGeneration) {
    provenanceMismatches.push("registrationGeneration");
  }
  if (gb.accountHomeIdentityHash !== sha256Hex(registration.accountHomeIdentity)) {
    provenanceMismatches.push("accountHomeIdentityHash");
  }
  const expectedThreadHash = context.evidenceContext
    ? context.evidenceContext.providerThreadRefHash ?? null
    : undefined;
  if (expectedThreadHash !== undefined &&
      (gb.providerThreadRefHash ?? null) !== expectedThreadHash) {
    provenanceMismatches.push("providerThreadRefHash");
  }
  if (!Object.hasOwn(gb, "providerThreadRefHash") ||
      (gb.providerThreadRefHash !== null &&
        !HEX_DIGEST.test(gb.providerThreadRefHash ?? ""))) {
    provenanceMismatches.push("providerThreadRefHash");
  }
  if (provenanceMismatches.length > 0) {
    return {
      ok: false,
      reasonCode:
        `admission_grant_provenance_mismatch:${[...new Set(provenanceMismatches)].join(",")}`,
    };
  }
  const contextFields = {
    messageId: gb.messageId,
    registrationGeneration: gb.registrationGeneration,
    accountHomeIdentity: registration.accountHomeIdentity,
  };
  const provenance = {
    recipientId: "s1_grant_renamed:recipientAgentId",
    claimLeaseId: "s1_grant_renamed:leaseId",
    payloadDigest: "s1_server_delivery_binding_digest",
    messageId: "s1_grant",
    registrationGeneration: "s1_grant",
    accountHomeIdentity: "s1_grant_hash_verified",
    providerThreadRefHash: "s1_grant",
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

function outcomeDetailCode(request) {
  const raw = request.reasonCode ?? request.outcome ?? request.disposition;
  return String(raw).replace(/[^a-z0-9_]/g, "_").slice(0, 64);
}

/**
 * CanonicalConfirmationRequest -> S1 EvidenceRequest, or hold.
 * Deferred/aborted/denied/proven-not-submitted go through the
 * G1 defer / G2 disposition-confirm endpoints in the confirmer,
 * never through evidence. providerThreadRef comes from the G6
 * evidence context fixed pre-claim (ref or null by design).
 */
export function mapDispositionToEvidence(request, context = {}) {
  const hold = (reasonCode) => ({ ok: false, hold: true, reasonCode });
  const { disposition, admissionId, evidenceId, binding } = request;
  let kind;
  let sideEffect;
  switch (disposition) {
    case "delivered":
      if (!isNonEmptyString(evidenceId)) return hold("canonical_evidence_id_missing");
      if (!isNonEmptyString(admissionId)) return hold("canonical_admission_id_missing");
      kind = "accepted_to_session";
      sideEffect = "accepted";
      break;
    case "failed_before_effect":
      if (!isNonEmptyString(admissionId)) return hold("canonical_admission_id_missing");
      kind = request.outcome === "failed_before_effect"
        ? "failed_definite" : "refused_before_inject";
      sideEffect = "none";
      break;
    case "reconciled_not_injected":
      if (!isNonEmptyString(admissionId)) return hold("canonical_admission_id_missing");
      kind = "refused_before_inject";
      sideEffect = "none";
      break;
    default:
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
      providerThreadRef: context.providerThreadRef ?? null,
      accountHomeIdentity: binding.accountHomeIdentity,
      payloadDigest: binding.payloadDigest.slice("sha256:".length),
      observedAt: context.observedAtIso ?? null,
      outcomeDetailCode: outcomeDetailCode(request),
      sideEffect,
    },
  };
}

export const EVIDENCE_TARGET_STATE = Object.freeze({
  accepted_to_session: "accepted_to_session",
  refused_before_inject: "refused_before_inject",
  failed_definite: "failed_definite",
  in_doubt_report: "in_doubt",
});

/** Validate an EvidenceResult against the exact retained payload. */
export function validateEvidenceResult(result, evidence, binding) {
  if (!result || typeof result !== "object") return "evidence_result_malformed";
  if (result.evidenceId !== evidence.evidenceId) return "evidence_result_mismatch";
  if (result.attemptId !== binding.attemptId) return "evidence_result_mismatch";
  if (result.deliveryId !== binding.deliveryId) return "evidence_result_mismatch";
  if (result.evidenceState !== EVIDENCE_TARGET_STATE[evidence.kind]) {
    return "evidence_result_state_mismatch";
  }
  if (typeof result.idempotentReplay !== "boolean") return "evidence_result_malformed";
  if (result.actorKind !== "node") return "evidence_result_mismatch";
  if (parseIsoMs(result.serverReceivedAt) === null) return "evidence_result_malformed";
  return null;
}

/** Definite admission denials: no grant was committed (contract §4.3). */
export const DEFINITE_ADMISSION_DENIALS = Object.freeze(new Set([
  "admission_conflict", "in_doubt_hold", "stale_epoch", "stale_generation",
  "lease_expired", "binding_mismatch", "capability_mismatch",
  "terminal_delivery",
]));
