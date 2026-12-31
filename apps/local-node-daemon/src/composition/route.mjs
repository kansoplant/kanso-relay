// Submit route + preflight adapters (contract §3): journal
// SubmitRoute over the Codex production adapter, and the sidecar preflight
// port over wrapper verify. The wrapper only observes; claim,
// admission, journal, settlement and ACK stay with the sidecar and
// composition. Pool lease facts come from the journal's expected
// lease, refreshed by the cached Pool check (same ref/epoch only).
import { Code, Outcome } from "../codex-b/contract.mjs";
import { permitBinding } from "../codex-b/permit-authority.mjs";
import { correlationIdFor, evidenceIdFor } from "./disposition.mjs";
import {
  attemptDigestBindingFor,
  sha256DigestOf,
  validateAttemptDigestBinding,
} from "./s1-mapping.mjs";

/**
 * PoolLeaseChecker wrapper caching the last ok lease, so wrapper
 * registration expiry reflects Pool renewal instead of the stale
 * intent-time expiry. Only a same-ref/same-epoch refresh is used.
 */
export class CachedPoolChecker {
  #pool;
  #lastOk = null;
  constructor(pool) {
    this.#pool = pool;
  }
  async check(request) {
    const result = await this.#pool.check(request);
    if (result?.kind === "ok") this.#lastOk = result;
    return result;
  }
  /** Expected journal lease with expiry refreshed when Pool renewed it. */
  refreshedLease(expected) {
    if (!expected) return null;
    const ok = this.#lastOk;
    if (ok && ok.poolLeaseRef === expected.poolLeaseRef &&
        ok.fencingEpoch === expected.fencingEpoch) {
      return { ...expected, expiresAtMs: ok.expiresAtMs };
    }
    return expected;
  }
  get lastOk() {
    return this.#lastOk;
  }
}

/**
 * Journal registration + Pool lease -> wrapper registration.
 * generation := registrationGeneration (sessionGeneration has no
 * wrapper field; gap G5). Model/policy/home paths are local
 * composition config the journal registration does not carry.
 */
export function wrapperRegistrationFor({ registration, poolLease, localConfig }) {
  return {
    // Exact expected-binding guard (CodexProductionAdapter) keys on
    // registrationId; the raw wrapper ignored it, the adapter does not.
    registrationId: registration.registrationId,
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
    // Submitted-content digest, distinct from the server binding
    // digest in binding.payloadDigest (contract §1.7).
    payloadDigest: sha256DigestOf(payload),
  };
}

/** Wrapper observation -> journal route outcome (contract §4). */
export function mapWrapperObservation(observation) {
  const code = observation?.code ?? "unknown_wrapper_outcome";
  switch (observation?.outcome) {
    case Outcome.DELIVERED:
      if (typeof observation.evidence?.evidenceId !== "string" ||
          observation.evidence.evidenceId === "") {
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
      return observation.provenNotSubmitted
        ? { outcome: "refused_before_accept", reasonCode: code }
        : { outcome: "ambiguous", reasonCode: code };
    default:
      return { outcome: "protocol_mismatch", reasonCode: code };
  }
}

export class WrapperSubmitRoute {
  constructor({
    wrapper, authority, journal, registration,
    payloadFor, poolLeaseFor, localConfig, finalPermissionFor,
  }) {
    this.wrapper = wrapper;
    this.authority = authority;
    this.journal = journal;
    this.registration = registration;
    this.payloadFor = payloadFor;
    this.poolLeaseFor = poolLeaseFor;
    this.localConfig = localConfig;
    this.finalPermissionFor = finalPermissionFor;
    this.observations = [];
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
    if (last?.transition !== "inject_started" ||
        last.seq !== permit.facts.injectStartedSeq ||
        this.journal.continuityAnchor.lastSeq !== this.journal.lastSeq) {
      return { outcome: "ambiguous", reasonCode: "inject_started_not_durable" };
    }
    const payload = this.payloadFor(binding);
    if (typeof payload !== "string") {
      return { outcome: "refused_before_accept", reasonCode: "payload_unavailable" };
    }
    const digestBinding = attemptDigestBindingFor(binding, payload);
    if (!validateAttemptDigestBinding(binding, payload, digestBinding)) {
      return { outcome: "refused_before_accept", reasonCode: "payload_digest_mismatch" };
    }
    const { poolLease, registration, delivery } = this.#shapes(binding);
    if (!poolLease || poolLease.poolLeaseRef !== permit.facts.poolLeaseRef ||
        poolLease.fencingEpoch !== permit.facts.poolFencingEpoch) {
      return { outcome: "refused_before_accept", reasonCode: "pool_lease_mismatch" };
    }
    const permitId = this.authority.bindJournalPermit({
      permit,
      attemptBinding: binding,
      wrapperBinding: permitBinding(registration, delivery),
      finalGate: (context) => this.finalPermissionFor(binding, permit, context),
    });
    const submitted = await this.wrapper.submit({ registration, delivery, permitId });
    this.observations.push(submitted);
    if (submitted.outcome !== Outcome.SUBMITTED) {
      return mapWrapperObservation(submitted);
    }
    const receipt = await this.wrapper.observe({
      registration, delivery, beforeRollout: submitted.beforeRollout,
    });
    this.observations.push(receipt);
    return mapWrapperObservation(receipt);
  }
}

const PREFLIGHT_CODE_TO_CHECK = Object.freeze({
  [Code.MODEL_NOT_ALLOWED]: "modelOk",
  [Code.POLICY_MISMATCH]: "policyOk",
  [Code.THREAD_NOT_LOADED]: "threadOk",
  [Code.THREAD_HOME_MISMATCH]: "threadOk",
  [Code.WORKSPACE_MISMATCH]: "threadOk",
  [Code.PROCESS_UNVERIFIED]: "processOk",
  [Code.ENV_OVERRIDE_PRESENT]: "processOk",
  [Code.ENV_UNREADABLE]: "processOk",
  [Code.ENV_PROVENANCE_UNKNOWN]: "processOk",
  [Code.ROLLOUT_UNREADABLE]: "integrityOk",
  [Code.RECEIPT_INCOMPLETE]: "integrityOk",
  [Code.LEASE_EXPIRED]: "processOk",
});

/**
 * Sidecar PreflightChecker over wrapper verify. Verify checks
 * binding/model/policy/process/env/rollout before idle, so a
 * `waiting` observation proves every earlier check passed and only
 * idle is false; a refusal maps its code to the failed check.
 */
export class WrapperPreflightAdapter {
  constructor({ wrapper, registration, payloadFor, poolLeaseFor, localConfig, now }) {
    this.wrapper = wrapper;
    this.registration = registration;
    this.payloadFor = payloadFor;
    this.poolLeaseFor = poolLeaseFor;
    this.localConfig = localConfig;
    this.now = now;
  }

  async check(request) {
    const b = request.binding;
    const base = {
      registrationId: b.registrationId,
      registrationGeneration: b.registrationGeneration,
      sessionGeneration: b.sessionGeneration,
      providerThreadRef: b.providerThreadRef,
      homeIdentityLocal: b.homeIdentityLocal,
      modelOk: false, policyOk: false, processOk: false,
      threadOk: false, idle: false, integrityOk: false,
      observedAtMs: this.now(),
    };
    const payload = this.payloadFor(b);
    const poolLease = this.poolLeaseFor(b);
    if (typeof payload !== "string" || !poolLease) {
      return { ...base, reasonCode: "preflight_context_unavailable" };
    }
    const registration = wrapperRegistrationFor({
      registration: this.registration, poolLease, localConfig: this.localConfig,
    });
    const delivery = wrapperDeliveryFor(b, payload);
    const observation = await this.wrapper.verify({ registration, delivery });
    const checks = {
      modelOk: true, policyOk: true, processOk: true,
      threadOk: true, idle: true, integrityOk: true,
    };
    if (observation.outcome === Outcome.READY) {
      return { ...base, ...checks, observedAtMs: this.now() };
    }
    if (observation.outcome === Outcome.WAITING) {
      return {
        ...base, ...checks, idle: false,
        observedAtMs: this.now(), reasonCode: observation.code,
      };
    }
    const failed = PREFLIGHT_CODE_TO_CHECK[observation.code];
    if (!failed) {
      return { ...base, observedAtMs: this.now(), reasonCode: observation.code };
    }
    // Checks before the failed one passed in verify order; later
    // checks are unproven and stay false.
    const order = ["modelOk", "policyOk", "processOk", "threadOk", "integrityOk", "idle"];
    const result = { ...base, observedAtMs: this.now(), reasonCode: observation.code };
    for (const field of order) {
      if (field === failed) break;
      result[field] = true;
    }
    return result;
  }
}
