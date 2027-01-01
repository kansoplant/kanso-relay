// Codex B wrapper contract constants.
//
// Source of truth: local-node-daemon Codex B wrapper spec, 2026-12-29
// (Owner-approved implementation slice: interface, mocks, tests, docs).
// This module is pure data. The pinned seam below is linked
// directly by the Rust helper (agent-relay-node git dependency,
// default-features=false; ADR-0047) behind these ports; this JS
// module itself links and runs no upstream code.

/** Upstream library pin for option B. Bumping it is a spec change. */
export const UPSTREAM_PIN = Object.freeze({
  repository: "AgentWorkforce/relay",
  revision: "6c500d5f3b5f1407c476ad84a647087d1840c73a",
  features: "default-features=false",
  crate: "agent-relay-node",
  // Relaycast Rust client SDK in the upstream build graph at this
  // rev: a lib-only client dependency, never instantiated by KANSO
  // (no server, no queue, no relaycast types named in helper source).
  relaycastRevision: "a7433eb24ab42d1106bf6a52edb956051a370cc5",
});

/**
 * The only upstream public APIs the B seam may call (spec §3.1).
 * Anything outside this list needs a spec amendment before use, even
 * when it is public upstream.
 */
export const SEAM_ALLOWLIST = Object.freeze([
  "agent_relay_node::relay::codex::runner::" +
    "{ProxyStream, CodexRunner, SystemRunner::proxy_in_account}",
  "agent_relay_node::relay::codex::app_server::" +
    "{loaded_threads, try_loaded_threads, send_if_loaded, " +
    "Hide::Never, TurnError}",
  "agent_relay_node::relay::codex::CodexConfig",
  "agent_relay_node::relay::codex::threads::read_one",
  // RolloutSummary::load/turn_for corroborate the KANSO trailer +
  // hash chain; idle()/recorded() alone never prove idle/receipt.
  "agent_relay_node::relay::codex::rollout::" +
    "{RolloutSummary::load, RolloutSummary::turn_for}",
  "agent_relay_node::relay::codex::processes::" +
    "{process_sessions, thread_is_live, running_app_server_in, " +
    "app_server_login_problem}",
  // Trust/env/identity are ProcessTable trait methods at the pin:
  // is_trusted_codex, command_line (actual process environment),
  // executable, process.
  "agent_relay_node::relay::process::" +
    "{ProcessTable::{is_trusted_codex, command_line, executable, " +
    "process}, SystemProcesses}",
  "agent_relay_node::relay::peer::current_uid",
]);

/**
 * Components the wrapper must never instantiate or call, directly or
 * through a helper (spec §1.1, §3.2). A seam exposing any of these
 * capabilities is rejected before it can submit.
 */
export const SEAM_DENYLIST = Object.freeze([
  "serve",
  "core",
  "cloudClient",
  "relaycastClient",
  "plugins",
  "telemetry",
  "fleet",
  "sandboxFleet",
  "steer",
  "sendToSpawned",
  "send_to_spawned",
  "send_spawned",
  "queueSend",
  "recentThreads",
  "finalAnswer",
  "autoAcceptApproval",
]);

/**
 * Upstream `Hide` for `send_if_loaded` (spec §3.1). The wrapper
 * always submits with `Hide::Never`: a submitted turn is never
 * hidden from the session/rollout, so receipt observation can see
 * the exact event it must verify. No caller option may change this.
 */
export const Hide = Object.freeze({ Never: "Never" });

/**
 * Observation outcomes (spec §8.3). The wrapper only observes and
 * reports one of these to the sidecar; the sidecar owns claim,
 * admission, settlement and ACK. `ready` and `submitted` are
 * observations, not lifecycle transitions: submitted is not
 * delivered, and delivered is not completed.
 */
export const Outcome = Object.freeze({
  READY: "ready",
  REFUSED: "refused",
  WAITING: "waiting",
  RETRY: "retry",
  SUBMITTED: "submitted",
  DELIVERED: "delivered",
  IN_DOUBT: "in_doubt",
});

/** Exact digest format for payload, rollout tail and event hashes. */
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;

export function isSha256Digest(value) {
  return typeof value === "string" && SHA256_DIGEST.test(value);
}

/** Deterministic refusal / deferral codes. No payload, no paths. */
export const Code = Object.freeze({
  INVALID_REGISTRATION: "invalid_registration",
  INVALID_BARE_NAME: "invalid_home_bare_name",
  LEASE_EXPIRED: "pool_lease_expired",
  MODEL_NOT_ALLOWED: "model_not_allowed",
  POLICY_MISMATCH: "policy_mismatch",
  ENV_OVERRIDE_PRESENT: "credential_override_present",
  ENV_UNREADABLE: "existing_process_env_unreadable",
  ENV_PROVENANCE_UNKNOWN: "existing_process_env_provenance_unknown",
  PERMIT_REQUIRED: "submit_permit_required",
  PERMIT_EXPIRED: "permit_expired",
  PERMIT_UNKNOWN: "submit_permit_unknown",
  PERMIT_CONSUMED: "submit_permit_consumed",
  PERMIT_BINDING_MISMATCH: "submit_permit_binding_mismatch",
  PERMIT_ALREADY_ISSUED: "submit_permit_already_issued",
  PERMIT_REPLACEMENT_FORBIDDEN: "submit_permit_replacement_forbidden",
  THREAD_NOT_LOADED: "thread_not_loaded",
  THREAD_HOME_MISMATCH: "thread_home_mismatch",
  WORKSPACE_MISMATCH: "workspace_mismatch",
  PROCESS_UNVERIFIED: "process_unverified",
  ROLLOUT_UNREADABLE: "rollout_unreadable",
  BUSY: "thread_busy",
  HIDDEN_WAITING: "hidden_waiting",
  DUPLICATE_GUARD: "duplicate_command_guard",
  RECEIPT_MISSING: "receipt_missing",
  RECEIPT_INCOMPLETE: "receipt_incomplete",
  RECEIPT_UNREADABLE: "receipt_unreadable",
  RECEIPT_MISMATCH: "receipt_mismatch",
  SUBMIT_AMBIGUOUS: "submit_ambiguous",
  SUBMIT_REFUSED: "submit_refused",
  TRANSIENT_NOT_SUBMITTED: "transient_not_submitted",
  // Production seam / Pool codes (activation packet §4C, R1/R3).
  // Approval pending and quota states defer (waiting) without
  // burning an attempt; binding mismatches refuse before submit;
  // native_unavailable is fail-closed until the pinned native
  // transport is actually linked and qualified (Gate 3).
  APPROVAL_PENDING: "approval_pending",
  NATIVE_UNAVAILABLE: "native_unavailable",
  QUOTA_LOW: "quota_low",
  QUOTA_STALE: "quota_stale",
  QUOTA_EXHAUSTED: "quota_exhausted",
  REGISTRATION_MISMATCH: "registration_mismatch",
  RECIPIENT_MISMATCH: "recipient_mismatch",
  GENERATION_MISMATCH: "generation_mismatch",
  HOME_MISMATCH: "home_mismatch",
  THREAD_MISMATCH: "thread_mismatch",
  POOL_LEASE_UNKNOWN: "pool_lease_unknown",
  POOL_LEASE_FENCING: "pool_lease_fencing",
  POOL_HOME_BUSY: "pool_home_busy",
  POOL_EXHAUSTED: "pool_exhausted",
  SUCCESSOR_NOT_QUALIFIED: "successor_not_qualified",
  RESUBMIT_FORBIDDEN: "resubmit_forbidden",
});

/**
 * Error a seam may throw. `provenNotSubmitted` is the only basis for a
 * retryable outcome: a timeout or lost response after a possible
 * submit is ambiguous and must become in_doubt (spec §8.3).
 */
export class SeamError extends Error {
  constructor(code, { provenNotSubmitted = false, transient = false } = {}) {
    super(code);
    this.name = "SeamError";
    this.code = code;
    this.provenNotSubmitted = provenNotSubmitted;
    this.transient = transient;
  }
}

/** Reject a seam object that exposes a denied capability (spec §1.1). */
export function assertSeamSurface(seam) {
  if (!seam || typeof seam !== "object") {
    throw new TypeError("seam port is required");
  }
  for (const denied of SEAM_DENYLIST) {
    if (typeof seam[denied] === "function") {
      throw new TypeError(`seam exposes denied capability: ${denied}`);
    }
  }
  for (const required of [
    "loadedThreads",
    "readThread",
    "verifyProcess",
    "rolloutState",
    "sendIfLoaded",
    "observeReceipt",
  ]) {
    if (typeof seam[required] !== "function") {
      throw new TypeError(`seam is missing required port: ${required}`);
    }
  }
  return seam;
}
