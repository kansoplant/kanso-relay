// Authoritative sidecar lane + one-shot submit-permit authority.
//
// The permit authority is owned by the sidecar and injected into
// every wrapper instance: it is the single place that issues,
// inspects and atomically consumes submit permits, serializes
// submits per thread (the lane) and remembers same-command submits.
// A per-wrapper guard could be bypassed by constructing a second
// wrapper, so the wrapper holds no guard state of its own and
// refuses to run without this authority. A replacement wrapper
// sharing the same authority (recovery) sees the same consumed
// permits and retained submitted/in_doubt commands.
//
// Permit lifecycle: issued → consumed_unknown → submitted |
// in_doubt | proven_not_submitted. Consumption is synchronous and
// happens immediately before the one send, after busy/verify has
// passed separately, so a busy defer never burns a permit. Once
// consumed, a permit can never be presented again: a transient
// proven-not-submitted outcome does not re-arm anything by itself —
// only the sidecar may issue a replacement permit, and only after
// proven_not_submitted. After ambiguity, or a crash between consume
// and outcome (consumed_unknown), no replacement permit may be
// issued for the same attempt or command; the sidecar must
// reconcile by receipt evidence first. The real sidecar authority
// must persist consumption before the send and treat a recovered
// consumed_unknown permit as locked; the in-memory implementation
// below is the reference/test double for that port, not durability.
//
// Issuance is the sidecar's alone: the wrapper only inspects,
// consumes and runs in the lane. Nothing here claims, admits,
// settles or ACKs a queue item.
import { Code, Outcome } from "./contract.mjs";

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

/**
 * Canonical exact binding a permit is issued for and consumed
 * against: recipient/generation/thread/home, message/attempt/
 * command/correlation/evidence, payload digest, model, policy and
 * Pool lease identity. Lease expiry is excluded (renewal must not
 * rebind a permit); expiry is checked at submit preflight.
 */
export function permitBinding(registration, delivery) {
  const r = registration ?? {};
  const d = delivery ?? {};
  const p = r.policy ?? {};
  return Object.freeze({
    recipientId: r.recipientId ?? null,
    generation: r.generation ?? null,
    threadId: r.threadId ?? null,
    homeBareName: r.homeBareName ?? null,
    homeIdentity: r.homeIdentity ?? null,
    workspaceCwd: r.workspaceCwd ?? null,
    model: r.model ?? null,
    policy: Object.freeze({
      sandbox: p.sandbox ?? null,
      approval: p.approval ?? null,
      networkAccess: p.networkAccess ?? null,
      mcpServers: Object.freeze(
        Array.isArray(p.mcpServers) ? [...p.mcpServers] : [],
      ),
      hookTrust: p.hookTrust ?? null,
    }),
    poolLeaseId: r.poolLease?.leaseId ?? null,
    poolLeaseEpoch: r.poolLease?.epoch ?? null,
    messageId: d.messageId ?? null,
    attemptId: d.attemptId ?? null,
    commandId: d.commandId ?? null,
    correlationId: d.correlationId ?? null,
    evidenceId: d.evidenceId ?? null,
    payloadDigest: d.payloadDigest ?? null,
  });
}

/** Full exact-binding fingerprint (permit issue/consume/guard). */
export function bindingFingerprint(binding) {
  return JSON.stringify(binding);
}

/** Command identity fingerprint: one command, one binding, ever. */
function commandFingerprint(binding) {
  return JSON.stringify([
    binding.recipientId,
    binding.generation,
    binding.threadId,
    binding.homeIdentity,
    binding.messageId,
    binding.commandId,
    binding.correlationId,
    binding.payloadDigest,
  ]);
}

const LOCKED_STATES = new Set(["consumed_unknown", "submitted", "in_doubt"]);

/** Reject an authority that cannot enforce permits/lane (W-A1/A2). */
export function assertPermitAuthoritySurface(authority) {
  if (!authority || typeof authority !== "object") {
    throw new TypeError("sidecar permit authority is required");
  }
  for (const required of ["inspectPermit", "consumePermit", "runSubmit"]) {
    if (typeof authority[required] !== "function") {
      throw new TypeError(`permit authority is missing port: ${required}`);
    }
  }
  return authority;
}

export class SidecarPermitAuthority {
  #permits = new Map();
  #commandBindings = new Map();
  #guard = new Map();
  #threadTails = new Map();
  #nextPermit = 0;

  /**
   * Sidecar-side issuance. Refuses a second live permit for an
   * attempt/command, any replacement after ambiguity/crash/submit,
   * and rebinding a command id to a different command binding. A
   * replacement is issuable only when every prior permit for the
   * attempt/command ended proven_not_submitted.
   */
  issuePermit(binding) {
    const fail = (code) => ({ ok: false, code });
    if (
      !binding ||
      !isNonEmptyString(binding.commandId) ||
      !isNonEmptyString(binding.attemptId)
    ) {
      return fail(Code.INVALID_REGISTRATION);
    }
    const known = this.#commandBindings.get(binding.commandId);
    if (known && known !== commandFingerprint(binding)) {
      return fail(Code.DUPLICATE_GUARD);
    }
    for (const permit of this.#permits.values()) {
      const sameAttempt = permit.binding.attemptId === binding.attemptId;
      const sameCommand = permit.binding.commandId === binding.commandId;
      if (!sameAttempt && !sameCommand) continue;
      if (permit.state === "issued") return fail(Code.PERMIT_ALREADY_ISSUED);
      if (LOCKED_STATES.has(permit.state)) {
        return fail(Code.PERMIT_REPLACEMENT_FORBIDDEN);
      }
    }
    this.#commandBindings.set(binding.commandId, commandFingerprint(binding));
    this.#nextPermit += 1;
    const permitId = `permit-${this.#nextPermit}`;
    const record = {
      permitId,
      binding,
      fingerprint: bindingFingerprint(binding),
      state: "issued",
    };
    this.#permits.set(permitId, record);
    return { ok: true, permit: Object.freeze({ permitId, binding }) };
  }

  #checkPermit(permitId, binding) {
    if (!isNonEmptyString(permitId)) {
      return { ok: false, code: Code.PERMIT_REQUIRED };
    }
    const record = this.#permits.get(permitId);
    if (!record) return { ok: false, code: Code.PERMIT_UNKNOWN };
    if (record.fingerprint !== bindingFingerprint(binding)) {
      return { ok: false, code: Code.PERMIT_BINDING_MISMATCH };
    }
    if (record.state !== "issued") {
      return { ok: false, code: Code.PERMIT_CONSUMED };
    }
    return { ok: true, record };
  }

  /** Non-consuming validity check, before busy/verify. */
  inspectPermit({ permitId, binding } = {}) {
    const check = this.#checkPermit(permitId, binding);
    return check.ok ? { ok: true } : check;
  }

  /**
   * Atomically consume the exact permit for the exact binding.
   * Synchronous check-and-mark: no await can interleave, and the
   * consumed_unknown state is recorded before any send is tried.
   */
  consumePermit({ permitId, binding } = {}) {
    const check = this.#checkPermit(permitId, binding);
    if (!check.ok) return check;
    check.record.state = "consumed_unknown";
    return { ok: true };
  }

  /**
   * Shared lane + same-command guard, across every wrapper using
   * this authority. The guard entry is registered synchronously:
   * same command + same binding + same permit joins the in-flight
   * or retained observation; any other binding/permit for the same
   * command is refused by `duplicate()` without consuming its
   * permit. Submits to one thread are serialized so verify→consume
   * →send never interleaves. On settle the permit outcome is
   * recorded from the observation; submitted/in_doubt retain the
   * guard, proven-not-submitted releases it (the consumed permit
   * itself stays consumed). A task that throws after consumption
   * is a crash/unknown: the guard stays locked and no replacement
   * permit can be issued for that attempt.
   */
  runSubmit({ commandId, fingerprint, permitId, threadKey, task, duplicate }) {
    if (commandId !== null && commandId !== undefined) {
      const existing = this.#guard.get(commandId);
      if (existing) {
        if (existing.fingerprint !== fingerprint || existing.permitId !== permitId) {
          return Promise.resolve(duplicate());
        }
        if (existing.locked) return Promise.resolve(duplicate());
        return existing.promise ?? Promise.resolve(existing.observation);
      }
    }
    const promise = this.#enqueue(threadKey, task);
    if (commandId !== null && commandId !== undefined) {
      const entry = { fingerprint, permitId, promise, locked: false };
      this.#guard.set(commandId, entry);
      promise.then(
        (observation) => this.#settle(commandId, entry, permitId, observation),
        () => {
          entry.locked = true;
          entry.promise = null;
          this.#recordPermitOutcome(permitId, null);
        },
      );
    }
    return promise;
  }

  #settle(commandId, entry, permitId, observation) {
    this.#recordPermitOutcome(permitId, observation);
    if (this.#guard.get(commandId) !== entry) return;
    if (
      observation.outcome === Outcome.SUBMITTED ||
      observation.outcome === Outcome.IN_DOUBT
    ) {
      entry.observation = observation;
      entry.promise = null;
    } else {
      this.#guard.delete(commandId);
    }
  }

  #recordPermitOutcome(permitId, observation) {
    const record = this.#permits.get(permitId);
    if (!record || record.state !== "consumed_unknown") return;
    if (!observation) return; // crash/unknown: stays locked
    if (observation.provenNotSubmitted) {
      record.state = "proven_not_submitted";
    } else if (observation.outcome === Outcome.SUBMITTED) {
      record.state = "submitted";
    } else {
      record.state = "in_doubt";
    }
  }

  #enqueue(threadKey, task) {
    const tail = this.#threadTails.get(threadKey) ?? Promise.resolve();
    const promise = tail.then(task, task);
    const settled = promise.then(
      () => {},
      () => {},
    );
    this.#threadTails.set(threadKey, settled);
    settled.then(() => {
      if (this.#threadTails.get(threadKey) === settled) {
        this.#threadTails.delete(threadKey);
      }
    });
    return promise;
  }
}
