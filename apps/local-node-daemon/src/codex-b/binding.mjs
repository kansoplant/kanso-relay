// Exact thread/home binding validation (spec §4, §5.3, §7).
// Pure functions: no I/O, no discovery, no guessing a recipient.
import { createHash } from "node:crypto";
import { Code, isSha256Digest } from "./contract.mjs";

const BARE_NAME = /^\.codex(?:-[A-Za-z0-9][A-Za-z0-9_-]*)?$/;

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

/**
 * A caller names a home by bare name only (e.g. ".codex-2"). Absolute
 * paths, separators, ".." and empty names are refused so a path, email
 * or credential can never ride in through the registration (spec §4.1).
 */
export function isValidHomeBareName(name) {
  return (
    isNonEmptyString(name) &&
    BARE_NAME.test(name) &&
    !name.includes("..") &&
    !name.includes("/") &&
    !name.includes("\\")
  );
}

/**
 * Validate a registration before any side effect. Returns
 * { ok: true } or { ok: false, code } — never throws for bad input,
 * and never repairs a missing field by inference.
 *
 * Required: immutable recipient, generation, provider "codex", exact
 * thread id, bare home name, opaque home identity, locally resolved
 * home path (local only, never evidence), approved workspace, a live
 * Pool lease, an explicitly registered model in the allowed set, and
 * the approved sandbox/approval/network policy.
 */
export function validateRegistration(registration, now = Date.now()) {
  const fail = (code) => ({ ok: false, code });
  if (!registration || typeof registration !== "object") {
    return fail(Code.INVALID_REGISTRATION);
  }
  const r = registration;
  if (!isNonEmptyString(r.recipientId)) return fail(Code.INVALID_REGISTRATION);
  if (!Number.isInteger(r.generation) || r.generation < 1) {
    return fail(Code.INVALID_REGISTRATION);
  }
  if (r.provider !== "codex") return fail(Code.INVALID_REGISTRATION);
  if (!isNonEmptyString(r.threadId)) return fail(Code.INVALID_REGISTRATION);
  if (!isValidHomeBareName(r.homeBareName)) return fail(Code.INVALID_BARE_NAME);
  if (!isNonEmptyString(r.homeIdentity)) return fail(Code.INVALID_REGISTRATION);
  if (!isNonEmptyString(r.homeRealPath)) return fail(Code.INVALID_REGISTRATION);
  if (!isNonEmptyString(r.workspaceCwd)) return fail(Code.INVALID_REGISTRATION);
  if (!r.poolLease || !isNonEmptyString(r.poolLease.leaseId)) {
    return fail(Code.INVALID_REGISTRATION);
  }
  if (!Number.isFinite(r.poolLease.expiresAt) || r.poolLease.expiresAt <= now) {
    return fail(Code.LEASE_EXPIRED);
  }
  if (!Number.isInteger(r.poolLease.epoch) || r.poolLease.epoch < 1) {
    return fail(Code.INVALID_REGISTRATION);
  }
  // Model preflight (spec §5.3): explicit in the registration and in
  // the allowed set for this home/account. The wrapper never swaps in
  // a different model to make a turn run.
  if (
    !isNonEmptyString(r.model) ||
    !Array.isArray(r.allowedModels) ||
    !r.allowedModels.includes(r.model)
  ) {
    return fail(Code.MODEL_NOT_ALLOWED);
  }
  const p = r.policy;
  if (
    !p ||
    !isNonEmptyString(p.sandbox) ||
    !isNonEmptyString(p.approval) ||
    typeof p.networkAccess !== "boolean" ||
    !Array.isArray(p.mcpServers)
  ) {
    return fail(Code.INVALID_REGISTRATION);
  }
  return { ok: true };
}

/** Delivery identity must match the registration exactly (spec §8.2). */
export function validateDelivery(registration, delivery) {
  const fail = (code) => ({ ok: false, code });
  if (!delivery || typeof delivery !== "object") {
    return fail(Code.INVALID_REGISTRATION);
  }
  for (const field of [
    "messageId",
    "attemptId",
    "commandId",
    // Correlation marker carried into the submitted event and matched
    // exactly on the receipt, so identical payloads stay distinct.
    "correlationId",
    "evidenceId",
    "payloadDigest",
    "payload",
  ]) {
    if (!isNonEmptyString(delivery[field])) return fail(Code.INVALID_REGISTRATION);
  }
  // The digest must be the sha256 of the exact payload string, not a
  // label the caller asserts: receipt correlation binds to this digest.
  const actualDigest = `sha256:${createHash("sha256")
    .update(delivery.payload, "utf8")
    .digest("hex")}`;
  if (!isSha256Digest(delivery.payloadDigest) || delivery.payloadDigest !== actualDigest) {
    return fail(Code.INVALID_REGISTRATION);
  }
  if (delivery.recipientId !== registration.recipientId) {
    return fail(Code.INVALID_REGISTRATION);
  }
  if (delivery.generation !== registration.generation) {
    return fail(Code.INVALID_REGISTRATION);
  }
  return { ok: true };
}

/**
 * The thread's live policy must equal the registered policy. The
 * wrapper never widens sandbox/network/MCP/hook trust to avoid an
 * approval, and never rewrites the thread policy to match (spec §7).
 */
export function policyMatches(registered, live) {
  if (!live || typeof live !== "object") return false;
  const sameList = (a, b) =>
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((item, index) => item === b[index]);
  return (
    live.sandbox === registered.sandbox &&
    live.approval === registered.approval &&
    live.networkAccess === registered.networkAccess &&
    sameList(registered.mcpServers, live.mcpServers) &&
    (registered.hookTrust ?? null) === (live.hookTrust ?? null)
  );
}
