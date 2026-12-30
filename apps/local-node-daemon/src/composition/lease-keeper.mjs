// Bounded queue-lease renewal (contract §6). Renews at one third of
// the remaining lease via an injected timer, validates every renew
// response binding, and stops at a renewal cap below the server cap
// or an overall hold deadline. Renewal never creates inject
// permission: the permission deadline still governs the send, and
// exhaustion/fencing loss is reported held, never a resend.
import { Reason } from "./disposition.mjs";

export class LeaseKeeper {
  #client;
  #now;
  #setTimer;
  #clearTimer;
  #maxRenewals;
  #holdDeadlineMs;
  #timer = null;
  state = null;

  constructor({
    client, now, setTimer, clearTimer,
    maxRenewals = 9, holdDeadlineMs = 25 * 60_000,
  }) {
    this.#client = client;
    this.#now = now;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
    this.#maxRenewals = maxRenewals;
    this.#holdDeadlineMs = holdDeadlineMs;
  }

  start({ batchId, entryId, leasedUntilMs }) {
    this.stop();
    this.state = {
      batchId, entryId, leasedUntilMs,
      renewals: 0,
      deadlineMs: this.#now() + this.#holdDeadlineMs,
      exhausted: false, lastErrorCode: null,
    };
    this.#schedule();
    return this.state;
  }

  #schedule() {
    if (!this.state || this.state.exhausted) return;
    const remaining = this.state.leasedUntilMs - this.#now();
    const delay = Math.max(1, Math.floor(remaining / 3));
    this.#timer = this.#setTimer(() => {
      this.#timer = null;
      void this.renewOnce();
    }, delay);
    this.#timer?.unref?.();
  }

  /** One renewal; also the deterministic test/operator entry point. */
  async renewOnce() {
    const state = this.state;
    if (!state) return { ok: false, code: "lease_keeper_inactive" };
    if (state.renewals >= this.#maxRenewals ||
        this.#now() >= state.deadlineMs) {
      state.exhausted = true;
      state.lastErrorCode = Reason.LEASE_RENEWAL_EXHAUSTED;
      return { ok: false, code: Reason.LEASE_RENEWAL_EXHAUSTED };
    }
    let result;
    try {
      result = await this.#client.renew(state.batchId);
    } catch (err) {
      // Definitive fencing/expiry loss: stop renewing, report held.
      state.exhausted = true;
      state.lastErrorCode = err?.code ?? "lease_renew_failed";
      return { ok: false, code: state.lastErrorCode };
    }
    const leasedUntilMs = Date.parse(result?.leasedUntil ?? "");
    const valid = result?.batchId === state.batchId &&
      Array.isArray(result.renewed) && result.renewed.includes(state.entryId) &&
      Number.isFinite(leasedUntilMs) && leasedUntilMs > this.#now();
    if (!valid) {
      state.exhausted = true;
      state.lastErrorCode = "lease_renew_response_invalid";
      return { ok: false, code: state.lastErrorCode };
    }
    state.leasedUntilMs = leasedUntilMs;
    state.renewals += 1;
    this.#schedule();
    return { ok: true, leasedUntilMs, renewals: state.renewals };
  }

  stop() {
    if (this.#timer !== null) {
      this.#clearTimer(this.#timer);
      this.#timer = null;
    }
  }

  get active() {
    return this.state !== null && !this.state.exhausted;
  }
}
