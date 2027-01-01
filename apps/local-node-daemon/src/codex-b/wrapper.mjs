// Codex B wrapper — observation seam only (spec §4.2, §6, §8.4).
//
// The wrapper exposes exactly three observations for the sidecar:
//   verify  — binding/model/policy preflight + live thread/process/
//             rollout integrity and idle check. No permit, no submit.
//   submit  — one sendIfLoaded (Hide::Never) under a mandatory
//             sidecar one-shot permit, after a fresh verify.
//             Submitted ≠ delivered.
//   observe — exact receipt-event verification against the
//             pre-submit snapshot.
// It never claims, admits, settles or ACKs: queue ownership,
// admission, journal, settlement and ACK belong to the sidecar,
// which acts on these observations. Lifecycle ports are refused in
// the constructor so the boundary cannot quietly grow back.
//
// Submit authority is not the wrapper's: the sidecar's permit
// authority (lane + one-shot permits + same-command guard) is
// injected and shared across wrapper instances, so a second or
// replacement wrapper cannot bypass it (W-A1/W-A2). Caller input is
// snapshotted and frozen synchronously before queueing; the queued
// task never re-reads mutable input. Busy/verify is separate from
// permit consumption: only a submit that passes fresh verify
// consumes its permit, atomically, immediately before the send.
// The wrapper never steers a busy turn, never auto-accepts
// approval, never spawns a replacement thread, and never falls
// back to another route or home. Ambiguity after a possible submit
// is in_doubt.
import {
  Code,
  Hide,
  Outcome,
  SeamError,
  assertSeamSurface,
} from "./contract.mjs";
import { validateDelivery, validateRegistration } from "./binding.mjs";
import { buildCleanEnv } from "./clean-env.mjs";
import { preflight } from "./preflight.mjs";
import {
  assertPermitAuthoritySurface,
  bindingFingerprint,
  permitBinding,
} from "./permit-authority.mjs";
import {
  observeDigestReceipt, observeReceiptCore,
} from "./receipt.mjs";
import {
  snapshotDelivery,
  snapshotObserveInput,
  snapshotRegistration,
  snapshotSubmitInput,
} from "./snapshot.mjs";

const LIFECYCLE_PORTS = [
  "journal",
  "admission",
  "claim",
  "admit",
  "settle",
  "ack",
  "acknowledge",
];

function bindingView(registration, delivery) {
  if (!registration || typeof registration !== "object") return null;
  const view = {
    recipientId: registration.recipientId ?? null,
    generation: registration.generation ?? null,
    threadId: registration.threadId ?? null,
    homeIdentity: registration.homeIdentity ?? null,
  };
  if (delivery && typeof delivery === "object") {
    view.commandId = delivery.commandId ?? null;
    view.correlationId = delivery.correlationId ?? null;
    view.payloadDigest = delivery.payloadDigest ?? null;
  }
  return Object.freeze(view);
}

export class CodexBWrapper {
  #seam;
  #authority;
  #now;

  constructor(options = {}) {
    const { seam, authority, now = () => Date.now(), ...rest } = options ?? {};
    for (const port of LIFECYCLE_PORTS) {
      if (Object.hasOwn(rest, port)) {
        throw new TypeError(
          `observation-only wrapper takes no lifecycle port: ${port}`,
        );
      }
    }
    const unknown = Object.keys(rest);
    if (unknown.length > 0) {
      throw new TypeError(`unknown wrapper option: ${unknown[0]}`);
    }
    this.#seam = assertSeamSurface(seam);
    // Mandatory shared sidecar authority: no authority, no wrapper,
    // so no instance can submit outside the lane/permit guard.
    this.#authority = assertPermitAuthoritySurface(authority);
    this.#now = now;
  }

  #observation(kind, outcome, code, registration, delivery, extra = {}) {
    return Object.freeze({
      kind,
      outcome,
      code,
      observedAt: this.#now(),
      binding: bindingView(registration, delivery),
      ...extra,
    });
  }

  #preflight(kind, registration, delivery) {
    return preflight({
      seam: this.#seam,
      now: this.#now,
      observation: (...args) => this.#observation(...args),
      kind,
      registration,
      delivery,
    });
  }

  /**
   * Observation: is the exact thread ready for this delivery?
   * Busy defers (waiting) without burning an attempt or a permit;
   * the sidecar decides when to ask again. Verify takes no permit
   * and consumes nothing. Nothing is claimed or submitted.
   */
  async verify(input = {}) {
    const source = input && typeof input === "object" ? input : {};
    const registration = snapshotRegistration(source.registration);
    const delivery =
      source.delivery === undefined
        ? undefined
        : snapshotDelivery(source.delivery);
    const { live, observation } = await this.#preflight(
      "verification", registration, delivery,
    );
    if (observation) return observation;
    return this.#observation(
      "verification", Outcome.READY, "ready", registration, delivery,
      { provenNotSubmitted: true, rollout: live.rollout },
    );
  }

  /**
   * Observation: submit once under a mandatory sidecar one-shot
   * permit. Input is snapshotted/frozen synchronously, before the
   * shared authority lane/guard registers the command, so caller
   * mutation while queued cannot change what is sent and a second
   * wrapper instance cannot double-submit the same command.
   */
  submit(input = {}) {
    const snapshot = snapshotSubmitInput(input);
    const { registration, delivery, permitId } = snapshot;
    if (permitId === null) {
      return Promise.resolve(
        this.#observation(
          "submission", Outcome.REFUSED, Code.PERMIT_REQUIRED,
          registration, delivery, { provenNotSubmitted: true },
        ),
      );
    }
    const binding = permitBinding(registration, delivery);
    const commandId =
      typeof delivery?.commandId === "string" && delivery.commandId.length > 0
        ? delivery.commandId
        : null;
    return this.#authority.runSubmit({
      commandId,
      fingerprint: bindingFingerprint(binding),
      permitId,
      threadKey: `${registration?.homeIdentity ?? ""}\0${registration?.threadId ?? ""}`,
      task: () => this.#submitOnce(snapshot, binding),
      duplicate: () =>
        this.#observation(
          "submission", Outcome.REFUSED, Code.DUPLICATE_GUARD,
          registration, delivery, { provenNotSubmitted: true },
        ),
    });
  }

  async #submitOnce(snapshot, binding) {
    const { registration, delivery, permitId, parentEnv } = snapshot;
    // Permit validity first (non-consuming): absent/unknown/wrong-
    // binding/consumed permits refuse deterministically, even on a
    // busy thread, and never reach the seam.
    let permitCheck;
    try {
      permitCheck = this.#authority.inspectPermit({ permitId, binding });
    } catch {
      permitCheck = { ok: false, code: Code.PERMIT_UNKNOWN };
    }
    if (!permitCheck?.ok) {
      return this.#observation(
        "submission", Outcome.REFUSED,
        permitCheck?.code ?? Code.PERMIT_UNKNOWN,
        registration, delivery, { provenNotSubmitted: true },
      );
    }
    // Busy/verify is separate from consumption: waiting/refused
    // here leaves the permit issued for a later submit.
    const { live, observation } = await this.#preflight(
      "submission", registration, delivery,
    );
    if (observation) return observation;
    // I-01 composed final gate: authority may fetch fresh exact-bound
    // current permission after every wrapper await. After it resolves,
    // only synchronous validation + consume + send initiation follow.
    let gateValidUntilMs = null;
    if (typeof this.#authority.finalGate === "function") {
      let gate;
      try {
        // The verified rollout snapshot rides along so the sidecar
      // can persist its G7 receipt anchor before the send; a gate
      // failure here is proven-not-submitted, permit unconsumed.
      gate = await this.#authority.finalGate({
        permitId, binding, registration, delivery, rollout: live.rollout,
      });
      } catch {
        gate = { ok: false, code: "inject_permission_unknown" };
      }
      if (!gate?.ok) {
        return this.#observation(
          "submission", Outcome.REFUSED,
          gate?.code ?? "inject_permission_unknown",
          registration, delivery,
          { provenNotSubmitted: true, rollout: live.rollout },
        );
      }
      gateValidUntilMs = gate.validUntilMs;
      if (!Number.isFinite(gate.validUntilMs) ||
          this.#now() >= gate.validUntilMs) {
        return this.#observation(
          "submission", Outcome.REFUSED, "inject_permission_expired",
          registration, delivery,
          { provenNotSubmitted: true, rollout: live.rollout },
        );
      }
    }
    // W-B1 final consumption boundary: synchronous revalidation of
    // lease expiry (and full registration/delivery) immediately before
    // permit consumption, with no await between check and consume.
    const finalCheck = validateRegistration(registration, this.#now());
    const finalDelivery = finalCheck.ok
      ? validateDelivery(registration, delivery)
      : finalCheck;
    if (!finalDelivery.ok) {
      return this.#observation(
        "submission", Outcome.REFUSED, finalDelivery.code,
        registration, delivery,
        { provenNotSubmitted: true, rollout: live.rollout },
      );
    }
    const clean = buildCleanEnv(parentEnv, registration);
    // Atomically consume the exact permit for the exact binding,
    // immediately before the one send. From here the permit can
    // never be presented again, whatever the send outcome.
    let consumed;
    try {
      consumed = this.#authority.consumePermit({ permitId, binding });
    } catch {
      consumed = { ok: false, code: Code.PERMIT_UNKNOWN };
    }
    if (!consumed?.ok) {
      return this.#observation(
        "submission", Outcome.REFUSED, consumed?.code ?? Code.PERMIT_UNKNOWN,
        registration, delivery,
        { provenNotSubmitted: true, rollout: live.rollout },
      );
    }
    let sent;
    try {
      sent = await this.#seam.sendIfLoaded({
        threadId: registration.threadId,
        homeIdentity: registration.homeIdentity,
        hide: Hide.Never,
        env: clean.env,
        cwd: clean.cwd,
        model: registration.model,
        policy: registration.policy,
        payload: delivery.payload,
        commandId: delivery.commandId,
        correlationId: delivery.correlationId,
        payloadDigest: delivery.payloadDigest,
        // Final-gate deadline for the helper facade: finalGate +
        // consumePermit ran immediately before this send, with no
        // await in between; the helper refuses permit_expired
        // before proxying if the window has closed.
        validUntilMs: gateValidUntilMs,
      });
    } catch (error) {
      if (error instanceof SeamError && error.provenNotSubmitted) {
        // Proven not submitted, but the permit stays consumed: the
        // guard does not re-arm. Only a fresh sidecar permit may
        // submit again; the authority records proven_not_submitted
        // so it may issue that replacement.
        return this.#observation(
          "submission",
          error.transient ? Outcome.RETRY : Outcome.REFUSED,
          error.transient ? Code.TRANSIENT_NOT_SUBMITTED : error.code,
          registration,
          delivery,
          { provenNotSubmitted: true, rollout: live.rollout },
        );
      }
      // Ambiguous: the payload may already be in the session. Never
      // retry, never requeue on this observation alone — in_doubt
      // until the sidecar reconciles by exact receipt evidence,
      // and no replacement permit for this attempt.
      return this.#observation(
        "submission", Outcome.IN_DOUBT, Code.SUBMIT_AMBIGUOUS,
        registration, delivery,
        { provenNotSubmitted: false, beforeRollout: live.rollout },
      );
    }
    if (sent?.submitted === false) {
      return this.#observation(
        "submission", Outcome.IN_DOUBT, Code.SUBMIT_AMBIGUOUS,
        registration, delivery,
        { provenNotSubmitted: false, beforeRollout: live.rollout },
      );
    }
    return this.#observation(
      "submission", Outcome.SUBMITTED, "submitted", registration, delivery,
      { provenNotSubmitted: false, beforeRollout: live.rollout },
    );
  }

  /**
   * Observation: does the exact receipt event exist in the rollout,
   * chained from the pre-submit snapshot? Only an exact, intact,
   * positively complete receipt observes delivered; missing,
   * incomplete, unreadable or mismatched receipt is in_doubt. The
   * sidecar settles/ACKs on this — the wrapper does not.
   */
  async observe(input = {}) {
    const { registration, delivery, beforeRollout: before } =
      snapshotObserveInput(input);
    const regCheck = validateRegistration(registration, this.#now());
    const delCheck = regCheck.ok
      ? validateDelivery(registration, delivery)
      : regCheck;
    if (!delCheck.ok) {
      return this.#observation(
        "receipt", Outcome.IN_DOUBT, delCheck.code, registration, delivery,
        { provenNotSubmitted: false },
      );
    }
    const result = await observeReceiptCore({
      seam: this.#seam, registration, delivery, before, now: this.#now,
    });
    return this.#observation(
      "receipt",
      result.ok ? Outcome.DELIVERED : Outcome.IN_DOUBT,
      result.code, registration, delivery,
      result.ok
        ? {
            provenNotSubmitted: false,
            evidence: result.evidence,
            receipt: result.receipt,
          }
        : { provenNotSubmitted: false },
    );
  }

  /**
   * G7 digest-only receipt observe after restart (receipt.mjs):
   * exact receipt by persisted anchor, no payload/lease/permit;
   * missing/mismatched stays in_doubt, never a resubmit.
   */
  async observeDigest(input = {}) {
    const result = await observeDigestReceipt({
      seam: this.#seam, anchor: input?.anchor, now: this.#now,
    });
    return this.#observation(
      "receipt",
      result.ok ? Outcome.DELIVERED : Outcome.IN_DOUBT,
      result.code, result.registration, result.delivery,
      result.ok
        ? {
            provenNotSubmitted: false,
            evidence: result.evidence,
            receipt: result.receipt,
          }
        : { provenNotSubmitted: false },
    );
  }
}
