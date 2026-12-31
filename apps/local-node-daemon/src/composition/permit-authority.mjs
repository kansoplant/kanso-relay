// One permit authority (contract §1.1): the journal SubmitPermit,
// minted only after inject_started is durable, is the only submit
// grant. This adapter exposes it behind the wrapper authority port:
// inspect is non-consuming, finalGate fetches fresh current
// permission as the last await, and consume delegates synchronously
// to the journal permit immediately before the one send. Issuance
// here refuses; the reference SidecarPermitAuthority is reused for
// lane serialization + same-command guard only.
import { Code } from "../codex-b/contract.mjs";
import {
  SidecarPermitAuthority,
  bindingFingerprint as wrapperBindingFingerprint,
} from "../codex-b/permit-authority.mjs";

export class JournalPermitAuthority {
  #lane = new SidecarPermitAuthority();
  #bound = new Map();
  #now;

  constructor({ now = () => Date.now() } = {}) {
    this.#now = now;
  }

  /**
   * Register the one journal permit for this submit. The permitId is
   * derived from the durable inject_started record, so the same
   * permit always maps to the same id and no other permit can reuse
   * it. Rebinding a different permit under the same id throws.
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
   * Last await before consume: fresh exact-bound current permission.
   * The deadline is rechecked synchronously by the wrapper and again
   * in consumePermit; no await follows this gate in the wrapper.
   */
  async finalGate({ permitId, binding, registration, delivery, rollout } = {}) {
    const check = this.#entry(permitId, binding);
    if (!check.ok) return check;
    if (typeof check.entry.finalGate !== "function") {
      return { ok: false, code: "inject_permission_unknown" };
    }
    const gate = await check.entry.finalGate({ registration, delivery, rollout });
    if (!gate?.ok) return gate ?? { ok: false, code: "inject_permission_unknown" };
    check.entry.finalPermissionValidUntilMs = gate.validUntilMs;
    return gate;
  }

  /**
   * Consume point: delegate to the journal permit synchronously,
   * immediately before sendIfLoaded. A throw becomes {ok:false} so
   * the wrapper refuses proven-not-submitted instead of the sidecar
   * recording a false in_doubt.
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
