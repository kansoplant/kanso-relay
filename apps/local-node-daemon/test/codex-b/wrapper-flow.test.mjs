import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Code,
  CodexBWrapper,
  Hide,
  MockCodexSeam,
  Outcome,
  SeamError,
  SidecarPermitAuthority,
  makeDelivery,
  makeRegistration,
  permitBinding,
} from "../../src/codex-b/index.mjs";

function setup(seamOptions = {}) {
  const seam = new MockCodexSeam(seamOptions);
  const authority = new SidecarPermitAuthority();
  const wrapper = new CodexBWrapper({ seam, authority });
  // Sidecar-side issuance: the wrapper itself never issues permits.
  const permitFor = (registration, delivery) => {
    const issued = authority.issuePermit(permitBinding(registration, delivery));
    assert.equal(issued.ok, true, JSON.stringify(issued));
    return issued.permit;
  };
  const inputFor = (registration, delivery, extra = {}) => ({
    registration,
    delivery,
    permit: permitFor(registration, delivery),
    ...extra,
  });
  return { seam, authority, wrapper, permitFor, inputFor };
}

const sendCount = (seam) =>
  seam.calls.filter((call) => call.name === "sendIfLoaded").length;

async function until(condition) {
  for (let i = 0; i < 100 && !condition(); i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(condition());
}

describe("observation-only boundary", () => {
  it("refuses lifecycle ports, missing authority, exposes no lifecycle method", () => {
    const seam = new MockCodexSeam();
    const authority = new SidecarPermitAuthority();
    for (const port of ["journal", "admission", "claim", "admit", "settle", "ack"]) {
      assert.throws(
        () => new CodexBWrapper({ seam, authority, [port]: {} }),
        /observation-only/,
        port,
      );
    }
    // No shared sidecar authority, no wrapper: a lone instance must
    // not be able to submit outside the lane/permit guard (W-A2).
    assert.throws(() => new CodexBWrapper({ seam }), /permit authority/);
    assert.throws(
      () => new CodexBWrapper({ seam, authority: {} }),
      /permit authority is missing port/,
    );
    const wrapper = new CodexBWrapper({ seam, authority });
    for (const method of ["deliver", "claim", "admit", "settle", "ack"]) {
      assert.equal(typeof wrapper[method], "undefined", method);
    }
    assert.equal(typeof wrapper.verify, "function");
    assert.equal(typeof wrapper.submit, "function");
    assert.equal(typeof wrapper.observe, "function");
  });

  it("returns observations for the sidecar, with no state transition", async () => {
    const { wrapper, inputFor } = setup();
    const registration = makeRegistration();
    const delivery = makeDelivery();
    const input = inputFor(registration, delivery, {
      parentEnv: { OPENAI_API_KEY: "simulated" },
    });
    const verification = await wrapper.verify({ registration, delivery });
    assert.equal(verification.kind, "verification");
    assert.equal(verification.outcome, Outcome.READY);
    assert.equal(verification.rollout.rolloutId, "rollout-thread-1");
    assert.equal(Object.hasOwn(verification, "kansoState"), false);

    // Verify consumed no permit: the same permit still submits.
    const submission = await wrapper.submit(input);
    // Submitted is not delivered: only observe can report delivery.
    assert.equal(submission.kind, "submission");
    assert.equal(submission.outcome, Outcome.SUBMITTED);
    assert.equal(submission.beforeRollout.offset, 100);
    assert.equal(Object.hasOwn(submission, "evidence"), false);

    const receipt = await wrapper.observe({ registration, delivery, submission });
    assert.equal(receipt.kind, "receipt");
    assert.equal(receipt.outcome, Outcome.DELIVERED);
    assert.equal(receipt.evidence.correlationId, "corr-1");
    assert.equal(receipt.evidence.eventId, "event-cmd-1");
    assert.equal(receipt.evidence.eventComplete, true);
    assert.equal(JSON.stringify(receipt.evidence).includes("/local/"), false);
  });

  it("sends clean env, correlation marker and Hide::Never once", async () => {
    const { seam, wrapper, inputFor } = setup();
    await wrapper.submit(inputFor(makeRegistration(), makeDelivery(), {
      parentEnv: { OPENAI_API_KEY: "simulated" },
    }));
    assert.equal(sendCount(seam), 1);
    const sent = seam.calls.find((call) => call.name === "sendIfLoaded");
    assert.equal(Object.hasOwn(sent.args.env, "OPENAI_API_KEY"), false);
    assert.equal(sent.args.env.CODEX_HOME, sent.args.env.CODEX_SQLITE_HOME);
    assert.equal(sent.args.correlationId, "corr-1");
    assert.equal(sent.args.commandId, "cmd-1");
    // Hide::Never is unconditional: no caller option can hide a turn.
    assert.equal(sent.args.hide, Hide.Never);
    assert.equal(sent.args.hide, "Never");
  });
});

describe("mandatory one-shot permit (W-A1)", () => {
  it("refuses absent and unknown permits without touching the seam", async () => {
    const { seam, wrapper } = setup();
    const registration = makeRegistration();
    const delivery = makeDelivery();
    for (const input of [
      { registration, delivery },
      { registration, delivery, permit: null },
      { registration, delivery, permit: {} },
      { registration, delivery, permit: { permitId: "" } },
    ]) {
      const result = await wrapper.submit(input);
      assert.equal(result.outcome, Outcome.REFUSED);
      assert.equal(result.code, Code.PERMIT_REQUIRED);
      assert.equal(result.provenNotSubmitted, true);
    }
    assert.equal(seam.calls.length, 0);
    const wrong = await wrapper.submit({
      registration,
      delivery,
      permit: { permitId: "permit-forged" },
    });
    assert.equal(wrong.code, Code.PERMIT_UNKNOWN);
    assert.equal(sendCount(seam), 0);
  });

  it("refuses a permit presented under a wrong binding, unconsumed", async () => {
    const { seam, wrapper, permitFor, authority } = setup();
    const registration = makeRegistration();
    const delivery = makeDelivery();
    const permit = permitFor(registration, delivery);
    const rebound = makeDelivery({ correlationId: "corr-other" });
    const result = await wrapper.submit({
      registration,
      delivery: rebound,
      permit,
    });
    assert.equal(result.outcome, Outcome.REFUSED);
    assert.equal(result.code, Code.PERMIT_BINDING_MISMATCH);
    assert.equal(sendCount(seam), 0);
    // Wrong presentation did not consume it: exact binding still works.
    assert.equal(
      authority.inspectPermit({
        permitId: permit.permitId,
        binding: permitBinding(registration, delivery),
      }).ok,
      true,
    );
    const submitted = await wrapper.submit({ registration, delivery, permit });
    assert.equal(submitted.outcome, Outcome.SUBMITTED);
    assert.equal(sendCount(seam), 1);
  });

  it("busy verify is separate: waiting never burns the permit", async () => {
    let idle = false;
    const { seam, wrapper, inputFor, authority } = setup({
      rollout: () => ({ idle }),
    });
    const registration = makeRegistration();
    const delivery = makeDelivery();
    const input = inputFor(registration, delivery);
    assert.equal(
      (await wrapper.verify({ registration, delivery })).outcome,
      Outcome.WAITING,
    );
    const deferred = await wrapper.submit(input);
    assert.equal(deferred.outcome, Outcome.WAITING);
    assert.equal(deferred.code, Code.BUSY);
    assert.equal(sendCount(seam), 0);
    assert.equal(
      authority.inspectPermit({
        permitId: input.permit.permitId,
        binding: permitBinding(registration, delivery),
      }).ok,
      true,
    );
    idle = true;
    assert.equal((await wrapper.submit(input)).outcome, Outcome.SUBMITTED);
    assert.equal(sendCount(seam), 1);
  });
});

describe("verify: preflight, busy defer, fail-closed rollout", () => {
  it("defers a busy or hidden-waiting thread, attempt not burned", async () => {
    for (const rollout of [{ idle: false }, { hiddenWaiting: true }]) {
      const { seam, wrapper } = setup({ rollout });
      const result = await wrapper.verify({
        registration: makeRegistration(),
        delivery: makeDelivery(),
      });
      assert.equal(result.outcome, Outcome.WAITING);
      assert.equal(result.provenNotSubmitted, true);
      assert.equal(sendCount(seam), 0);
    }
  });

  it("treats unreadable, torn or integrity-broken rollout as fail-closed", async () => {
    const cases = [
      { readable: false },
      { eventComplete: false },
      { eventComplete: undefined },
      { tailHash: undefined },
      { tailHash: "sha256:not-a-hash" },
      { rolloutId: "" },
      { offset: 100.5 },
      { sequence: -1 },
      { threadId: "thread-other" },
      { homeIdentity: "other-home" },
    ];
    for (const rollout of cases) {
      const { seam, wrapper, inputFor } = setup({ rollout });
      const result = await wrapper.submit(
        inputFor(makeRegistration(), makeDelivery()),
      );
      assert.equal(result.outcome, Outcome.REFUSED, JSON.stringify(rollout));
      assert.equal(sendCount(seam), 0);
    }
    const { seam, wrapper } = setup({ rolloutError: new Error("torn file") });
    const result = await wrapper.verify({
      registration: makeRegistration(),
      delivery: makeDelivery(),
    });
    assert.equal(result.code, Code.ROLLOUT_UNREADABLE);
    assert.equal(sendCount(seam), 0);
  });

  it("keeps model/policy preflight and exact binding refusals", async () => {
    const registration = makeRegistration();
    const cases = [
      [{ loaded: { homeIdentity: "other-home", threadIds: ["thread-1"] } },
        Code.THREAD_HOME_MISMATCH],
      [{ loaded: { homeIdentity: "home-hash-2", threadIds: [] } },
        Code.THREAD_NOT_LOADED],
      [{ process: { ok: true, homeIdentity: "home-hash-2", pid: 1 } },
        Code.PROCESS_UNVERIFIED],
      [{ registration, thread: {
          threadId: "thread-1", homeIdentity: "home-hash-2",
          workspaceCwd: registration.workspaceCwd, model: "model-other",
          policy: registration.policy } },
        Code.MODEL_NOT_ALLOWED],
      [{ registration, thread: {
          threadId: "thread-1", homeIdentity: "home-hash-2",
          workspaceCwd: registration.workspaceCwd, model: registration.model,
          policy: { ...registration.policy, networkAccess: true } } },
        Code.POLICY_MISMATCH],
    ];
    for (const [options, code] of cases) {
      const { seam, wrapper, inputFor } = setup(options);
      const result = await wrapper.submit(
        inputFor(registration, makeDelivery()),
      );
      assert.equal(result.code, code);
      assert.equal(result.provenNotSubmitted, true);
      assert.equal(sendCount(seam), 0);
    }
    const { seam, wrapper, inputFor } = setup();
    const result = await wrapper.submit(
      inputFor(makeRegistration({ model: "model-unsupported" }), makeDelivery()),
    );
    assert.equal(result.code, Code.MODEL_NOT_ALLOWED);
    assert.equal(sendCount(seam), 0);
  });

  it("refuses unknown/error/missing process env provenance (W-A3)", async () => {
    const registration = makeRegistration();
    const cleanEnv = {
      CODEX_HOME: registration.homeRealPath,
      CODEX_SQLITE_HOME: registration.homeRealPath,
    };
    const base = {
      ok: true,
      homeIdentity: "home-hash-2",
      pid: 4242,
      startTime: "2026-12-29T00:00:00Z",
      executable: "codex",
    };
    const cases = [
      // Clean-looking env, unproven origin: refuse, never pass.
      [{ ...base, envObserved: cleanEnv }, Code.ENV_PROVENANCE_UNKNOWN],
      [{ ...base, envProvenance: "unknown", envObserved: cleanEnv },
        Code.ENV_PROVENANCE_UNKNOWN],
      [{ ...base, envProvenance: "error", envObserved: cleanEnv },
        Code.ENV_PROVENANCE_UNKNOWN],
      [{ ...base, envProvenance: null, envObserved: cleanEnv },
        Code.ENV_PROVENANCE_UNKNOWN],
      // Verified provenance but no env map: unreadable, not a pass.
      [{ ...base, envProvenance: "verified" }, Code.ENV_UNREADABLE],
      [{ ...base, envProvenance: "verified", envObserved: null },
        Code.ENV_UNREADABLE],
      [{ ...base, envProvenance: "verified",
          envObserved: { ...cleanEnv, CODEX_ACCESS_TOKEN: "simulated" } },
        Code.ENV_OVERRIDE_PRESENT],
    ];
    for (const [process, code] of cases) {
      const { seam, wrapper, inputFor } = setup({ process });
      const result = await wrapper.submit(
        inputFor(registration, makeDelivery()),
      );
      assert.equal(result.outcome, Outcome.REFUSED, JSON.stringify(process));
      assert.equal(result.code, code);
      assert.equal(sendCount(seam), 0);
    }
  });
});

describe("shared authority across instances (W-A2)", () => {
  it("two wrappers, same command and permit, join into one send", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { seam, authority, wrapper, inputFor } = setup({ sendGate: gate });
    const other = new CodexBWrapper({ seam, authority });
    const input = inputFor(makeRegistration(), makeDelivery());
    const first = wrapper.submit(input);
    const second = other.submit(input);
    await until(() => sendCount(seam) === 1);
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.outcome, Outcome.SUBMITTED);
    assert.equal(a, b);
    assert.equal(sendCount(seam), 1);
    // Recovery/new wrapper on the same authority returns the
    // retained observation instead of resubmitting.
    const recovered = new CodexBWrapper({ seam, authority });
    assert.equal(await recovered.submit(input), a);
    assert.equal(sendCount(seam), 1);
  });

  it("concurrent wrong binding from a second wrapper is refused", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { seam, authority, wrapper, inputFor } = setup({ sendGate: gate });
    const other = new CodexBWrapper({ seam, authority });
    const registration = makeRegistration();
    const input = inputFor(registration, makeDelivery());
    const first = wrapper.submit(input);
    const rebound = await other.submit({
      registration,
      delivery: makeDelivery({ correlationId: "corr-other" }),
      permit: input.permit,
    });
    assert.equal(rebound.outcome, Outcome.REFUSED);
    assert.equal(rebound.code, Code.DUPLICATE_GUARD);
    await until(() => sendCount(seam) === 1);
    release();
    assert.equal((await first).outcome, Outcome.SUBMITTED);
    const reboundAfter = await other.submit({
      registration,
      delivery: makeDelivery({ payload: "different payload" }),
      permit: input.permit,
    });
    assert.equal(reboundAfter.code, Code.DUPLICATE_GUARD);
    assert.equal(sendCount(seam), 1);
  });

  it("queued input is snapshotted: later mutation changes nothing", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { seam, wrapper, inputFor, permitFor } = setup({ sendGate: gate });
    const registration = makeRegistration();
    const first = wrapper.submit(inputFor(registration, makeDelivery()));
    await until(() => sendCount(seam) === 1);
    // Second command queues in the lane behind the first.
    const queuedRegistration = makeRegistration();
    const queuedDelivery = makeDelivery({
      messageId: "msg-2",
      attemptId: "attempt-2",
      commandId: "cmd-2",
      correlationId: "corr-2",
      evidenceId: "ev-2",
      payload: "queued payload",
    });
    const issued = permitFor(queuedRegistration, queuedDelivery);
    const queuedInput = {
      registration: queuedRegistration,
      delivery: queuedDelivery,
      permit: { permitId: issued.permitId },
      parentEnv: { PATH: "/usr/bin" },
    };
    const second = wrapper.submit(queuedInput);
    // Mutate everything the caller still holds while it is queued.
    queuedRegistration.threadId = "thread-mutated";
    queuedRegistration.model = "model-mutated";
    queuedRegistration.policy.networkAccess = true;
    queuedDelivery.payload = "mutated payload";
    queuedDelivery.correlationId = "corr-mutated";
    queuedInput.permit.permitId = "permit-forged";
    queuedInput.parentEnv.OPENAI_API_KEY = "simulated";
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.outcome, Outcome.SUBMITTED);
    assert.equal(b.outcome, Outcome.SUBMITTED);
    assert.equal(sendCount(seam), 2);
    const sent = seam.calls.filter((call) => call.name === "sendIfLoaded")[1];
    assert.equal(sent.args.threadId, "thread-1");
    assert.equal(sent.args.payload, "queued payload");
    assert.equal(sent.args.correlationId, "corr-2");
    assert.equal(sent.args.model, "model-a");
    assert.equal(sent.args.policy.networkAccess, false);
    assert.equal(Object.hasOwn(sent.args.env, "OPENAI_API_KEY"), false);
  });

  it("serializes different commands to the same thread", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const { seam, wrapper, inputFor } = setup({ sendGate: gate });
    const registration = makeRegistration();
    const first = wrapper.submit(inputFor(registration, makeDelivery()));
    const second = wrapper.submit(inputFor(registration, makeDelivery({
      messageId: "msg-2",
      attemptId: "attempt-2",
      commandId: "cmd-2",
      correlationId: "corr-2",
      evidenceId: "ev-2",
    })));
    await until(() => sendCount(seam) === 1);
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.outcome, Outcome.SUBMITTED);
    assert.equal(b.outcome, Outcome.SUBMITTED);
    assert.equal(sendCount(seam), 2);
    assert.equal(seam.maxActiveSends, 1);
    const sentIds = seam.calls
      .filter((call) => call.name === "sendIfLoaded")
      .map((call) => call.args.commandId);
    assert.deepEqual(sentIds, ["cmd-1", "cmd-2"]);
    assert.equal(b.beforeRollout.offset, 110);
    assert.equal(b.beforeRollout.sequence, 8);
  });
});

describe("lease expiry at final boundary (W-B1)", () => {
  for (const method of ["loadedThreads", "readThread", "verifyProcess", "rolloutState"]) {
    it(`refuses with zero sends when lease expires during ${method}`, async () => {
      let clock = 1000;
      const seam = new MockCodexSeam();
      const original = seam[method].bind(seam);
      seam[method] = async (...args) => { const r = await original(...args); clock = 3000; return r; };
      const authority = new SidecarPermitAuthority();
      const wrapper = new CodexBWrapper({ seam, authority, now: () => clock });
      const registration = makeRegistration({ poolLease: { leaseId: "lease-1", epoch: 1, expiresAt: 2000 } });
      const delivery = makeDelivery();
      const issued = authority.issuePermit(permitBinding(registration, delivery));
      const result = await wrapper.submit({ registration, delivery, permit: issued.permit });
      assert.equal(result.outcome, Outcome.REFUSED, method);
      assert.equal(result.code, Code.LEASE_EXPIRED, method);
      assert.equal(result.provenNotSubmitted, true, method);
      assert.equal(sendCount(seam), 0, method);
    });
  }

  it("refuses queued submit whose lease expires while waiting in lane", async () => {
    let clock = 1000;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const seam = new MockCodexSeam({ sendGate: gate });
    const authority = new SidecarPermitAuthority();
    const wrapper = new CodexBWrapper({ seam, authority, now: () => clock });
    const registration = makeRegistration({ poolLease: { leaseId: "lease-1", epoch: 1, expiresAt: 2000 } });
    const mk = (n) => {
      const delivery = makeDelivery({ messageId: `msg-${n}`, attemptId: `attempt-${n}`, commandId: `cmd-${n}`, correlationId: `corr-${n}`, evidenceId: `ev-${n}` });
      return { registration, delivery, permit: authority.issuePermit(permitBinding(registration, delivery)).permit };
    };
    const first = wrapper.submit(mk(1));
    const second = wrapper.submit(mk(2));
    await until(() => sendCount(seam) === 1);
    clock = 3000;
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.outcome, Outcome.SUBMITTED);
    assert.equal(b.outcome, Outcome.REFUSED);
    assert.equal(b.code, Code.LEASE_EXPIRED);
    assert.equal(sendCount(seam), 1);
  });
});

describe("ambiguous submit, transient and receipt observation", () => {
  it("maps ambiguity to in_doubt, blocks resubmit and replacement", async () => {
    const { seam, authority, wrapper, inputFor } = setup({
      sendError: new Error("socket lost"),
    });
    const registration = makeRegistration();
    const delivery = makeDelivery();
    const input = inputFor(registration, delivery);
    const result = await wrapper.submit(input);
    assert.equal(result.outcome, Outcome.IN_DOUBT);
    assert.equal(result.code, Code.SUBMIT_AMBIGUOUS);
    assert.equal(result.provenNotSubmitted, false);
    assert.equal(await wrapper.submit(input), result);
    // No replacement permit for the same attempt after ambiguity,
    // and a recovered wrapper on the same authority cannot resend.
    const replacement = authority.issuePermit(
      permitBinding(registration, delivery),
    );
    assert.equal(replacement.ok, false);
    assert.equal(replacement.code, Code.PERMIT_REPLACEMENT_FORBIDDEN);
    const recovered = new CodexBWrapper({ seam, authority });
    assert.equal(await recovered.submit(input), result);
    assert.equal(sendCount(seam), 1);
  });

  it("transient proven-not-submitted does not re-arm the permit", async () => {
    const seamOptions = {
      sendError: new SeamError("connection_refused", {
        provenNotSubmitted: true,
        transient: true,
      }),
    };
    const { seam, wrapper, inputFor, permitFor } = setup(seamOptions);
    const registration = makeRegistration();
    const delivery = makeDelivery();
    const input = inputFor(registration, delivery);
    const result = await wrapper.submit(input);
    assert.equal(result.outcome, Outcome.RETRY);
    assert.equal(result.provenNotSubmitted, true);
    seamOptions.sendError = null;
    // Same consumed permit: refused, no second send (no re-arm).
    const reused = await wrapper.submit(input);
    assert.equal(reused.outcome, Outcome.REFUSED);
    assert.equal(reused.code, Code.PERMIT_CONSUMED);
    assert.equal(sendCount(seam), 1);
    // Only a fresh sidecar-issued replacement permit may retry.
    const replacement = permitFor(registration, delivery);
    const retried = await wrapper.submit({
      registration,
      delivery,
      permit: replacement,
    });
    assert.equal(retried.outcome, Outcome.SUBMITTED);
    assert.equal(sendCount(seam), 2);
  });

  it("observes in_doubt for missing, incomplete or unreadable receipt", async () => {
    const registration = makeRegistration();
    const delivery = makeDelivery();
    for (const [receipt, code] of [
      [null, Code.RECEIPT_MISSING],
      [{ readable: false, recorded: true }, Code.RECEIPT_UNREADABLE],
      [{ readable: true, recorded: false }, Code.RECEIPT_MISSING],
      // Recorded but not positively complete (torn event): in_doubt.
      [{ readable: true, recorded: true, eventComplete: false },
        Code.RECEIPT_INCOMPLETE],
      [{ readable: true, recorded: true }, Code.RECEIPT_INCOMPLETE],
    ]) {
      const { wrapper, inputFor } = setup({ receipt });
      const submission = await wrapper.submit(inputFor(registration, delivery));
      const result = await wrapper.observe({ registration, delivery, submission });
      assert.equal(result.outcome, Outcome.IN_DOUBT);
      assert.equal(result.code, code);
    }
    const { wrapper, inputFor } = setup({
      receiptError: new Error("rollout torn"),
    });
    const submission = await wrapper.submit(inputFor(registration, delivery));
    const result = await wrapper.observe({ registration, delivery, submission });
    assert.equal(result.outcome, Outcome.IN_DOUBT);
    assert.equal(result.code, Code.RECEIPT_UNREADABLE);
  });

  it("observes in_doubt without a valid pre-submit snapshot", async () => {
    const { wrapper } = setup();
    const result = await wrapper.observe({
      registration: makeRegistration(),
      delivery: makeDelivery(),
      beforeRollout: { rolloutId: "rollout-thread-1", offset: 100 },
    });
    assert.equal(result.outcome, Outcome.IN_DOUBT);
    assert.equal(result.code, Code.ROLLOUT_UNREADABLE);
  });
});
