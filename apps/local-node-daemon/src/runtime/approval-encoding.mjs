// Method-specific approval response encoding (plan v0.5 §2).
// Each whitelisted provider method has its own response schema
// (pinned reference drive.rs): modern command/file approvals
// take {decision}, legacy aliases take approved/abort,
// permissions takes a permissions object at turn scope, and
// requestUserInput takes an answers map. Encoding a generic
// {decision} for all of them is a protocol error, so every
// write path (decision, expiry, journal failure, turn-end
// settlement) goes through here. No session scope, ever.
import { isNonEmptyString, isPlainObject } from "./errors.mjs";
import {
  isPermissionNarrowing, isValidPermissionProfile,
} from "./permission-profile.mjs";

export const MODERN_DECISION_METHODS = Object.freeze([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
]);
export const LEGACY_DECISION_METHODS = Object.freeze([
  "execCommandApproval",
  "applyPatchApproval",
]);
export const PERMISSIONS_METHOD =
  "item/permissions/requestApproval";
export const USER_INPUT_METHOD = "item/tool/requestUserInput";

const bad = (code) => ({ ok: false, code });

/**
 * Typed params validation per method, beyond the broker's
 * thread/turn binding. Only payloads the response encoding
 * depends on are required; anything malformed fails closed.
 */
export function validateApprovalParams(method, params) {
  if (!isPlainObject(params)) return bad("approval_params_invalid");
  if (method === PERMISSIONS_METHOD) {
    if (!isValidPermissionProfile(params.permissions)) {
      return bad("approval_params_invalid");
    }
  }
  if (method === USER_INPUT_METHOD) {
    const questions = params.questions;
    if (!Array.isArray(questions) || questions.length === 0 ||
        questions.length > 16) {
      return bad("approval_params_invalid");
    }
    const ids = new Set();
    for (const q of questions) {
      if (!isPlainObject(q) || !isNonEmptyString(q.id) ||
          !isNonEmptyString(q.question) || ids.has(q.id)) {
        return bad("approval_params_invalid");
      }
      ids.add(q.id);
      if (q.options !== undefined &&
          (!Array.isArray(q.options) ||
            q.options.some((o) => !isPlainObject(o) ||
              !isNonEmptyString(o.label)))) {
        return bad("approval_params_invalid");
      }
    }
  }
  return { ok: true };
}

function encodePermissions(decision, params, supplied) {
  if (decision === "decline") {
    return { ok: true,
      result: { permissions: {}, scope: "turn" } };
  }
  const requested = params.permissions;
  const granted = supplied ?? requested;
  // Full typed narrowing: every nested value/path/capability
  // granted must be a subset of the exact request (finding 8).
  if (!isPermissionNarrowing(requested, granted)) {
    return bad("decision_permissions_invalid");
  }
  return { ok: true, result: {
    permissions: structuredClone(granted), scope: "turn" } };
}

function normalizeAnswer(value) {
  const list = typeof value === "string" ? [value]
    : Array.isArray(value) ? value
    : isPlainObject(value) && Array.isArray(value.answers)
      ? value.answers : null;
  if (!list || list.length === 0 ||
      list.some((a) => !isNonEmptyString(a))) return null;
  return list;
}

function encodeUserInput(decision, params, answers) {
  if (decision === "decline") {
    return { ok: true, result: { answers: {} } };
  }
  if (!isPlainObject(answers)) {
    return bad("decision_answers_required");
  }
  const questions = params.questions;
  const known = new Set(questions.map((q) => q.id));
  for (const key of Object.keys(answers)) {
    if (!known.has(key)) return bad("decision_answers_invalid");
  }
  const out = {};
  for (const q of questions) {
    const list = normalizeAnswer(answers[q.id]);
    if (!list) return bad("decision_answers_required");
    if (Array.isArray(q.options) && q.options.length > 0) {
      const labels = new Set(q.options.map((o) => o.label));
      if (list.some((a) => !labels.has(a))) {
        return bad("decision_answers_invalid");
      }
    }
    out[q.id] = { answers: list };
  }
  return { ok: true, result: { answers: out } };
}

/**
 * Encode one human decision (or decline settlement) for the
 * exact method. Returns {ok:true, result} or {ok:false, code};
 * a failed encode writes nothing and consumes no reference.
 */
export function encodeApprovalResponse(method, decision,
  { params = {}, answers = null, permissions = null } = {}) {
  if (decision !== "accept" && decision !== "decline") {
    return bad("decision_not_allowed");
  }
  if (MODERN_DECISION_METHODS.includes(method)) {
    return { ok: true, result: { decision } };
  }
  if (LEGACY_DECISION_METHODS.includes(method)) {
    return { ok: true, result: {
      decision: decision === "accept" ? "approved" : "abort" } };
  }
  if (method === PERMISSIONS_METHOD) {
    return encodePermissions(decision, params, permissions);
  }
  if (method === USER_INPUT_METHOD) {
    return encodeUserInput(decision, params, answers);
  }
  return bad("approval_method_not_whitelisted");
}

/** Decline settlement encoding for expiry/failure/turn end. */
export function encodeApprovalDecline(method, params = {}) {
  return encodeApprovalResponse(method, "decline", { params });
}
