import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Code,
  Outcome,
  SidecarPermitAuthority,
  assertPermitAuthoritySurface,
  bindingFingerprint,
  makeDelivery,
  makeRegistration,
  permitBinding,
  snapshotSubmitInput,
} from "../../src/codex-b/index.mjs";

const registration = makeRegistration();
const delivery = makeDelivery();
const binding = permitBinding(registration, delivery);

function issued(authority, bound = binding) {
  const result = authority.issuePermit(bound);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.permit;
}

describe("permit issue/inspect/consume", () => {
  it("consumes the exact permit for the exact binding, once only", () => {
    const authority = new SidecarPermitAuthority();
    const permit = issued(authority);
    assert.deepEqual(
      authority.inspectPermit({ permitId: permit.permitId, binding }),
      { ok: true },
    );
    assert.deepEqual(
      authority.consumePermit({ permitId: permit.permitId, binding }),
      { ok: true },
    );
    // One-shot: inspect and re-consume both refuse as consumed.
    assert.equal(
      authority.inspectPermit({ permitId: permit.permitId, binding }).code,
      Code.PERMIT_CONSUMED,
    );
    assert.equal(
      authority.consumePermit({ permitId: permit.permitId, binding }).code,
      Code.PERMIT_CONSUMED,
    );
  });

  it("refuses absent, unknown and wrong-binding permits", () => {
    const authority = new SidecarPermitAuthority();
    const permit = issued(authority);
    assert.equal(
      authority.inspectPermit({ permitId: null, binding }).code,
      Code.PERMIT_REQUIRED,
    );
    assert.equal(
      authority.consumePermit({ permitId: "permit-forged", binding }).code,
      Code.PERMIT_UNKNOWN,
    );
    const wrongBinding = permitBinding(
      registration,
      makeDelivery({ correlationId: "corr-other" }),
    );
    assert.equal(
      authority.consumePermit({ permitId: permit.permitId, binding: wrongBinding })
        .code,
      Code.PERMIT_BINDING_MISMATCH,
    );
    // Every bound field matters, including model and policy.
    for (const bound of [
      permitBinding(makeRegistration({ model: "model-b" }), delivery),
      permitBinding(
        makeRegistration({
          policy: { ...registration.policy, networkAccess: true },
        }),
        delivery,
      ),
      permitBinding(makeRegistration({ threadId: "thread-2" }), delivery),
    ]) {
      assert.equal(
        authority.inspectPermit({ permitId: permit.permitId, binding: bound }).code,
        Code.PERMIT_BINDING_MISMATCH,
      );
    }
    // None of the refusals consumed the permit.
    assert.equal(
      authority.consumePermit({ permitId: permit.permitId, binding }).ok,
      true,
    );
  });

  it("issues no second live permit and never rebinds a command", () => {
    const authority = new SidecarPermitAuthority();
    issued(authority);
    assert.equal(authority.issuePermit(binding).code, Code.PERMIT_ALREADY_ISSUED);
    const rebound = permitBinding(
      registration,
      makeDelivery({ correlationId: "corr-other" }),
    );
    assert.equal(authority.issuePermit(rebound).code, Code.DUPLICATE_GUARD);
    assert.equal(
      authority.issuePermit(permitBinding(registration, makeDelivery({
        commandId: "",
      }))).code,
      Code.INVALID_REGISTRATION,
    );
  });
});

describe("replacement rules", () => {
  async function runOutcome(authority, permit, observation) {
    return authority.runSubmit({
      commandId: delivery.commandId,
      fingerprint: bindingFingerprint(binding),
      permitId: permit.permitId,
      threadKey: "home-hash-2\0thread-1",
      task: async () => {
        assert.equal(
          authority.consumePermit({ permitId: permit.permitId, binding }).ok,
          true,
        );
        return observation;
      },
      duplicate: () => ({ outcome: Outcome.REFUSED, provenNotSubmitted: true }),
    });
  }

  it("allows replacement only after proven not submitted", async () => {
    const authority = new SidecarPermitAuthority();
    const permit = issued(authority);
    await runOutcome(authority, permit, {
      outcome: Outcome.RETRY,
      provenNotSubmitted: true,
    });
    const replacement = issued(authority);
    assert.notEqual(replacement.permitId, permit.permitId);
    assert.equal(
      authority.inspectPermit({ permitId: permit.permitId, binding }).code,
      Code.PERMIT_CONSUMED,
    );
  });

  it("forbids replacement after ambiguity, same attempt or command", async () => {
    const authority = new SidecarPermitAuthority();
    const permit = issued(authority);
    await runOutcome(authority, permit, {
      outcome: Outcome.IN_DOUBT,
      provenNotSubmitted: false,
    });
    assert.equal(
      authority.issuePermit(binding).code,
      Code.PERMIT_REPLACEMENT_FORBIDDEN,
    );
    const newAttempt = permitBinding(registration, makeDelivery({
      attemptId: "attempt-2",
      evidenceId: "ev-2",
    }));
    assert.equal(
      authority.issuePermit(newAttempt).code,
      Code.PERMIT_REPLACEMENT_FORBIDDEN,
    );
  });

  it("forbids replacement after a crash between consume and outcome", () => {
    const authority = new SidecarPermitAuthority();
    const permit = issued(authority);
    // Consumed, then the wrapper dies before any outcome is
    // recorded: consumed_unknown stays locked (W-A1 crash rule).
    assert.equal(
      authority.consumePermit({ permitId: permit.permitId, binding }).ok,
      true,
    );
    assert.equal(
      authority.issuePermit(binding).code,
      Code.PERMIT_REPLACEMENT_FORBIDDEN,
    );
    assert.equal(
      authority.inspectPermit({ permitId: permit.permitId, binding }).code,
      Code.PERMIT_CONSUMED,
    );
  });

  it("locks the guard when the submit task throws after consuming", async () => {
    const authority = new SidecarPermitAuthority();
    const permit = issued(authority);
    await assert.rejects(
      authority.runSubmit({
        commandId: delivery.commandId,
        fingerprint: bindingFingerprint(binding),
        permitId: permit.permitId,
        threadKey: "home-hash-2\0thread-1",
        task: async () => {
          authority.consumePermit({ permitId: permit.permitId, binding });
          throw new Error("wrapper crashed mid-submit");
        },
        duplicate: () => ({ outcome: Outcome.REFUSED, provenNotSubmitted: true }),
      }),
      /crashed/,
    );
    const duplicate = await authority.runSubmit({
      commandId: delivery.commandId,
      fingerprint: bindingFingerprint(binding),
      permitId: permit.permitId,
      threadKey: "home-hash-2\0thread-1",
      task: async () => ({ outcome: Outcome.SUBMITTED }),
      duplicate: () => ({ outcome: Outcome.REFUSED, code: Code.DUPLICATE_GUARD }),
    });
    assert.equal(duplicate.code, Code.DUPLICATE_GUARD);
    assert.equal(
      authority.issuePermit(binding).code,
      Code.PERMIT_REPLACEMENT_FORBIDDEN,
    );
  });
});

describe("authority surface and input snapshot", () => {
  it("requires the inspect/consume/lane ports", () => {
    const authority = new SidecarPermitAuthority();
    assert.equal(assertPermitAuthoritySurface(authority), authority);
    assert.throws(() => assertPermitAuthoritySurface(null), /required/);
    assert.throws(
      () => assertPermitAuthoritySurface({ inspectPermit() {}, consumePermit() {} }),
      /missing port: runSubmit/,
    );
  });

  it("snapshots and freezes bound data before enqueue (W-A2)", () => {
    const reg = makeRegistration();
    const del = makeDelivery();
    const input = {
      registration: reg,
      delivery: del,
      permit: { permitId: "permit-1" },
      parentEnv: { PATH: "/usr/bin" },
    };
    const snapshot = snapshotSubmitInput(input);
    reg.threadId = "thread-mutated";
    reg.policy.networkAccess = true;
    reg.poolLease.leaseId = "lease-mutated";
    del.payload = "mutated payload";
    input.permit.permitId = "permit-forged";
    input.parentEnv.PATH = "/mutated";
    assert.equal(snapshot.registration.threadId, "thread-1");
    assert.equal(snapshot.registration.policy.networkAccess, false);
    assert.equal(snapshot.registration.poolLease.leaseId, "lease-1");
    assert.equal(snapshot.delivery.payload, "simulated payload");
    assert.equal(snapshot.permitId, "permit-1");
    assert.equal(snapshot.parentEnv.PATH, "/usr/bin");
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot.registration), true);
    assert.equal(Object.isFrozen(snapshot.registration.policy), true);
    assert.equal(Object.isFrozen(snapshot.delivery), true);
  });
});
