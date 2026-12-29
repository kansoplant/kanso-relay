// I-02 digest contract: server ciphertext-binding digest and exact
// submitted-content digest are distinct values linked by
// AttemptDigestBinding v1 (shared contract).
import { createHash } from "node:crypto";

export function sha256DigestOf(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}
const HEX_DIGEST = /^[0-9a-f]{64}$/;

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}
/** Exact S1 expectedPayloadDigest construction (ciphertext-bound). */
export function serverDeliveryBindingDigestFor({
  messageId, deliveryId, attemptId, recipientId, contentCiphertext,
}) {
  const ciphertextHash = sha256Hex(contentCiphertext);
  return sha256Hex([
    "kanso-delivery-payload-v1", messageId, deliveryId, attemptId,
    recipientId, ciphertextHash,
  ].join("|"));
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
/** Versioned AttemptDigestBinding v1 association (shared contract). */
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

