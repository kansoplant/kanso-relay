// Runtime supervisor errors (plan v0.5 §2/§4/§5). Codes are the
// stable, log-safe surface: messages equal the code so no path,
// token or params can leak through an error string.
export class RuntimeError extends Error {
  constructor(code, detail = null) {
    super(code);
    this.code = code;
    if (detail !== null) this.detail = detail;
  }
}

export const RuntimeCode = Object.freeze({
  INVALID_REQUESTED: "runtime_requested_invalid",
  INVALID_TRANSITION: "runtime_transition_invalid",
  REGISTRY_MIXED_REVISION: "registry_mixed_revision",
  REGISTRY_CORRUPT: "registry_corrupt",
  REGISTRY_LOCKED: "registry_supervisor_locked",
  SEQUENCE_UNAVAILABLE: "registry_sequence_unavailable",
  LEASE_ACQUIRE_FAILED: "lease_acquire_failed",
  LEASE_RENEW_FAILED: "lease_renew_failed",
  LEASE_NOT_CLAIMABLE: "lease_not_claimable",
  LEASE_SECOND_CHILD: "lease_second_child_refused",
  LEASE_RELEASE_UNSAFE: "lease_release_unsafe",
  CHILD_ADAPTER_UNAVAILABLE: "child_adapter_unavailable",
  CHILD_SPEC_INVALID: "child_spec_invalid",
  CHILD_NOT_SUSPENDED_IN_JOB: "child_not_suspended_in_job",
  CHILD_EXIT_UNVERIFIED: "child_exit_unverified",
  FOREIGN_SERVER_ANSWERED: "foreign_server_answered",
  THREAD_START_FAILED: "thread_start_failed",
  THREAD_NOT_LOADED: "thread_not_loaded",
  REGISTRATION_FAILED: "registration_failed",
  PROOF_INVALID: "owned_launch_ack_invalid",
  NOT_CLAIMABLE: "runtime_not_claimable",
  DELIVERY_GRANT_EXPIRED: "delivery_grant_expired",
  BINDING_BLOCKED_IN_DOUBT: "binding_blocked_in_doubt",
  RECOVERY_REQUIRED: "runtime_recovery_required",
  PRIOR_LAUNCH_UNRESOLVED: "runtime_prior_launch_unresolved",
  LEASE_ACTIVATION_FAILED: "lease_activation_failed",
  LEASE_QUIESCE_FAILED: "lease_quiesce_failed",
  LEASE_RELEASE_REFUSED: "lease_release_refused",
  DELIVERY_BUSY: "delivery_busy",
  DELIVERY_QUEUE_FULL: "delivery_queue_full",
});

export const fail = (code, detail = null) => {
  throw new RuntimeError(code, detail);
};

export const isNonEmptyString = (v) =>
  typeof v === "string" && v.length > 0;
export const isPlainObject = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
