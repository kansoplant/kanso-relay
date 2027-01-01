// Production Codex adapter (activation packet §4C, R1/R3).
//
// Wraps the observation-only CodexBWrapper with the production
// gates the packet requires, keeping exactly three observations:
//   verify  — exact expected-binding guard, native availability,
//             Pool readiness/pre-intent quota+fencing, then the
//             wrapper's live binding/idle/approval check.
//   submit  — same guards, then the wrapper's permit-bound single
//             `send_if_loaded` (Hide::Never). The Pool fencing /
//             expiry / known-exhausted-quota check runs again at
//             the composed final gate, synchronously after the
//             authority gate's await, and once more synchronously
//             in consumePermit immediately before delegation; the
//             wrapper consumes synchronously immediately before
//             the send, with no await between check and send.
//   observe — exact receipt verification via the wrapper; any
//             binding/native/receipt failure here is in_doubt,
//             never a guessed delivered and never a resubmit.
//
// Binding is exact: registration, recipient, generation, home,
// thread, workspace, model and policy must all equal the
// adapter's expected binding; any mismatch refuses before submit
// with send count 0. There is no discovery, no fallback
// home/thread/model, no spawn, no steer, no auto-approval and no
// policy widening. Busy, hidden-waiting, approval-pending and
// quota-low/stale defer (waiting) without burning an attempt or
// consuming a permit. The adapter owns no claim/admission/
// journal/settlement/ACK; the sidecar acts on observations.
import { Code, Outcome } from "../codex-b/contract.mjs";
import { policyMatches } from "../codex-b/binding.mjs";
import { CodexBWrapper } from "../codex-b/wrapper.mjs";
import {
  UnavailableNativeTransport, assertNativeTransport,
} from "./native-transport.mjs";

const EXPECTED_FIELDS = [
  "registrationId", "recipientId", "generation", "homeIdentity",
  "homeBareName", "threadId", "workspaceCwd", "model", "policy",
];

function assertExpectedBinding(expected) {
  if (!expected || typeof expected !== "object") {
    throw new TypeError("expectedBinding is required");
  }
  for (const field of EXPECTED_FIELDS) {
    const value = expected[field];
    const ok = field === "generation"
      ? Number.isInteger(value) && value >= 1
      : field === "policy"
        ? value && typeof value === "object"
        : typeof value === "string" && value.length > 0;
    if (!ok) throw new TypeError(`expectedBinding.${field} is required`);
  }
  return Object.freeze({ ...expected });
}

/**
 * Field-by-field exact-binding guard. Returns { ok: true } or
 * { ok: false, code } naming the first mismatched field class.
 */
export function validateExpectedBinding(expected, registration, delivery) {
  const fail = (code) => ({ ok: false, code });
  if (!registration || typeof registration !== "object") {
    return fail(Code.INVALID_REGISTRATION);
  }
  const r = registration;
  if (r.registrationId !== expected.registrationId) {
    return fail(Code.REGISTRATION_MISMATCH);
  }
  if (r.recipientId !== expected.recipientId) return fail(Code.RECIPIENT_MISMATCH);
  if (r.generation !== expected.generation) return fail(Code.GENERATION_MISMATCH);
  if (r.homeIdentity !== expected.homeIdentity ||
      r.homeBareName !== expected.homeBareName) {
    return fail(Code.HOME_MISMATCH);
  }
  if (r.threadId !== expected.threadId) return fail(Code.THREAD_MISMATCH);
  if (r.workspaceCwd !== expected.workspaceCwd) return fail(Code.WORKSPACE_MISMATCH);
  if (r.model !== expected.model) return fail(Code.MODEL_NOT_ALLOWED);
  if (!policyMatches(expected.policy, r.policy)) return fail(Code.POLICY_MISMATCH);
  if (delivery !== undefined) {
    if (!delivery || typeof delivery !== "object") {
      return fail(Code.INVALID_REGISTRATION);
    }
    if (delivery.recipientId !== expected.recipientId) {
      return fail(Code.RECIPIENT_MISMATCH);
    }
    if (delivery.generation !== expected.generation) {
      return fail(Code.GENERATION_MISMATCH);
    }
  }
  return { ok: true };
}

export class CodexProductionAdapter {
  #wrapper;
  #transport;
  #expected;
  #pool;
  #now;

  constructor({ authority, transport, expectedBinding, pool = null, now = () => Date.now() } = {}) {
    this.#expected = assertExpectedBinding(expectedBinding);
    // Fail-closed default: no transport injected means no native
    // binary is linked, and every observation says so.
    this.#transport = assertNativeTransport(
      transport ?? new UnavailableNativeTransport(),
    );
    this.#pool = pool;
    this.#now = now;
    this.#wrapper = new CodexBWrapper({
      seam: this.#transport,
      authority: pool ? this.#composeAuthority(authority) : authority,
      now,
    });
  }

  /**
   * Compose the sidecar permit authority with the Pool final
   * gate. The authority gate is awaited first; the Pool
   * fencing/expiry/known-exhausted check runs synchronously
   * after that last await, so a takeover, release, held lease,
   * quota exhaustion or expiry landing during the authority
   * fetch still refuses. The returned validUntilMs is the
   * earliest deadline of the two gates. consumePermit rechecks
   * the Pool synchronously immediately before delegating, and
   * the wrapper calls consume synchronously immediately before
   * sendIfLoaded with no await in between, so no Pool change
   * can slip between the last check and the send; a Pool
   * failure at consume never delegates, leaving the permit
   * issued and the submit proven not submitted.
   */
  #composeAuthority(authority) {
    const pool = this.#pool;
    const registrationId = this.#expected.registrationId;
    const checkPool = (binding) => pool.checkLease({
      leaseId: binding?.poolLeaseId,
      epoch: binding?.poolLeaseEpoch,
      homeIdentity: binding?.homeIdentity,
      registrationId,
    }, "final_gate");
    return {
      inspectPermit: (args) => authority.inspectPermit(args),
      consumePermit: (args) => {
        const poolCheck = checkPool(args?.binding);
        if (!poolCheck.ok) return { ok: false, code: poolCheck.code };
        return authority.consumePermit(args);
      },
      runSubmit: (args) => authority.runSubmit(args),
      finalGate: async ({ permitId, binding, registration, delivery, rollout }) => {
        let gate = null;
        if (typeof authority.finalGate === "function") {
          gate = await authority.finalGate({
            permitId, binding, registration, delivery, rollout,
          });
          if (!gate?.ok) return gate ?? { ok: false, code: "inject_permission_unknown" };
        }
        const poolCheck = checkPool(binding);
        if (!poolCheck.ok) return { ok: false, code: poolCheck.code };
        return {
          ok: true,
          validUntilMs: gate
            ? Math.min(poolCheck.validUntilMs, gate.validUntilMs)
            : poolCheck.validUntilMs,
        };
      },
    };
  }

  /** Metadata-only health: native availability + frozen pin. */
  health() {
    const info = this.#transport.describe();
    const available = this.#transport.available === true;
    return Object.freeze({
      nativeAvailable: available,
      code: available ? "ready" : Code.NATIVE_UNAVAILABLE,
      repository: info.repository ?? null,
      revision: info.revision ?? null,
      features: info.features ?? null,
      nativeLinked: info.nativeLinked === true,
      relaycastBuildDependency:
        info.relaycastBuildDependency ?? null,
      relaycastClientInstantiated:
        info.relaycastClientInstantiated ?? null,
      registrationId: this.#expected.registrationId,
      recipientId: this.#expected.recipientId,
      homeIdentity: this.#expected.homeIdentity,
      threadId: this.#expected.threadId,
      pool: this.#pool ? this.#pool.snapshot() : null,
    });
  }

  #observation(kind, outcome, code, registration, delivery, extra = {}) {
    return Object.freeze({
      kind,
      outcome,
      code,
      observedAt: this.#now(),
      binding: Object.freeze({
        registrationId: registration?.registrationId ?? null,
        recipientId: registration?.recipientId ?? null,
        generation: registration?.generation ?? null,
        threadId: registration?.threadId ?? null,
        homeIdentity: registration?.homeIdentity ?? null,
        commandId: delivery?.commandId ?? null,
        correlationId: delivery?.correlationId ?? null,
        payloadDigest: delivery?.payloadDigest ?? null,
      }),
      attemptBurned: false,
      ...extra,
    });
  }

  /**
   * Pre-submit guards shared by verify/submit. Returns an
   * observation to short-circuit with, or null to proceed.
   * Quota/busy-class Pool results defer (waiting); binding and
   * native failures refuse. Nothing here consumes a permit.
   */
  #preSubmitGuard(kind, registration, delivery, { requireLease }) {
    const binding = validateExpectedBinding(this.#expected, registration, delivery);
    if (!binding.ok) {
      return this.#observation(kind, Outcome.REFUSED, binding.code,
        registration, delivery, { provenNotSubmitted: true });
    }
    if (this.#transport.available !== true) {
      return this.#observation(kind, Outcome.REFUSED, Code.NATIVE_UNAVAILABLE,
        registration, delivery, { provenNotSubmitted: true });
    }
    if (this.#pool) {
      const lease = registration.poolLease;
      const check = lease?.leaseId
        ? this.#pool.checkLease({
            leaseId: lease.leaseId,
            epoch: lease.epoch,
            homeIdentity: registration.homeIdentity,
            registrationId: this.#expected.registrationId,
          }, "pre_intent")
        : requireLease
          ? { ok: false, outcome: "refused", code: Code.POOL_LEASE_UNKNOWN }
          : this.#pool.readiness({
              registrationId: this.#expected.registrationId,
              homeIdentity: this.#expected.homeIdentity,
            });
      if (!check.ok) {
        return this.#observation(
          kind,
          check.outcome === "waiting" ? Outcome.WAITING : Outcome.REFUSED,
          check.code, registration, delivery,
          { provenNotSubmitted: true },
        );
      }
    }
    return null;
  }

  /** Observation: exact thread ready? Defers busy/approval/quota. */
  async verify(input = {}) {
    const { registration, delivery } = input ?? {};
    const guard = this.#preSubmitGuard("verification", registration, delivery,
      { requireLease: false });
    if (guard) return guard;
    return this.#wrapper.verify(input);
  }

  /** Observation: one permit-bound send_if_loaded, or defer/refuse. */
  async submit(input = {}) {
    const { registration, delivery } = input ?? {};
    const guard = this.#preSubmitGuard("submission", registration, delivery,
      { requireLease: true });
    if (guard) return guard;
    return this.#wrapper.submit(input);
  }

  /**
   * Observation: exact receipt present? Post-submit failures —
   * binding drift, native unavailable, receipt mismatch — are
   * in_doubt: reconcile by evidence/operator, never resubmit.
   */
  async observe(input = {}) {
    const { registration, delivery } = input ?? {};
    const binding = validateExpectedBinding(this.#expected, registration, delivery);
    if (!binding.ok) {
      return this.#observation("receipt", Outcome.IN_DOUBT, binding.code,
        registration, delivery,
        { provenNotSubmitted: false, attemptBurned: true });
    }
    if (this.#transport.available !== true) {
      return this.#observation("receipt", Outcome.IN_DOUBT,
        Code.NATIVE_UNAVAILABLE, registration, delivery,
        { provenNotSubmitted: false, attemptBurned: true });
    }
    return this.#wrapper.observe(input);
  }

  /**
   * G7 digest-only receipt observe after restart: the anchor must
   * name exactly the expected registration/recipient/generation/
   * thread/home; native unavailability or any mismatch is
   * in_doubt, never a resubmit.
   */
  async observeDigest(input = {}) {
    const anchor = input?.anchor;
    const registration = anchor && typeof anchor === "object"
      ? {
          registrationId: anchor.registrationId,
          recipientId: anchor.recipientId,
          generation: anchor.registrationGeneration,
          threadId: anchor.threadId,
          homeIdentity: anchor.homeIdentity,
        }
      : null;
    const delivery = anchor && typeof anchor === "object"
      ? { commandId: anchor.commandId, correlationId: anchor.correlationId }
      : null;
    const expected = this.#expected;
    if (!registration ||
        registration.registrationId !== expected.registrationId ||
        registration.recipientId !== expected.recipientId ||
        registration.generation !== expected.generation ||
        registration.threadId !== expected.threadId ||
        registration.homeIdentity !== expected.homeIdentity) {
      return this.#observation("receipt", Outcome.IN_DOUBT,
        Code.RECEIPT_MISMATCH, registration, delivery,
        { provenNotSubmitted: false, attemptBurned: true });
    }
    if (this.#transport.available !== true) {
      return this.#observation("receipt", Outcome.IN_DOUBT,
        Code.NATIVE_UNAVAILABLE, registration, delivery,
        { provenNotSubmitted: false, attemptBurned: true });
    }
    return this.#wrapper.observeDigest(input);
  }
}
