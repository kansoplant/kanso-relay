// L0 tests for the rehearsal adapters: every mapping table row,
// grant field-by-field fail-closed behaviour, and the one-authority
// permit delegation (ADR-0039 decisions 1-4).
import test from "node:test";
import assert from "node:assert/strict";
import { permitBinding } from "../../src/codex-b/permit-authority.mjs";
import {
  IDS, T0, rehearsalBinding, rehearsalRegistration,
} from "./harness.mjs";
import {
  JournalPermitAuthority,
  evidenceIdFor,
  mapAdmissionRequestToS1,
  mapDispositionToEvidence,
  mapS1GrantToJournalGrant,
  mapS1Permission,
  mapWrapperObservation,
} from "./adapters.mjs";

const binding = rehearsalBinding();
const registration = rehearsalRegistration();
const iso = (ms) => new Date(ms).toISOString();

function s1Grant(overrides = {}) {
  return {
    admissionId: "adm-1",
    evidenceState: "admitted",
    admittedAt: iso(T0),
    binding: {
      recipientAgentId: binding.recipientId,
      deliveryId: binding.deliveryId,
      attemptId: binding.attemptId,
      attemptNo: binding.attemptNo,
      nodeId: binding.nodeId,
      registrationId: binding.registrationId,
      sessionGeneration: binding.sessionGeneration,
      routeEpoch: binding.routeEpoch,
      leaseId: binding.claimLeaseId,
      commandId: binding.commandId,
      payloadDigest: binding.payloadDigest.replace(/^sha256:/, ""),
      capabilityVersion: binding.capabilityVersion,
    },
    idempotentReplay: false,
    injectPermission: {
      allowed: true,
      checkedAt: iso(T0),
      validUntil: iso(T0 + 60_000),
      denialCode: null,
    },
    ...overrides,
  };
}

test("grant mapping: renames, digest format, ISO->epoch, provenance", () => {
  const result = mapS1GrantToJournalGrant(s1Grant(), {
    binding, registration,
  });
  assert.equal(result.ok, true);
  assert.equal(result.grant.admittedAtMs, T0);
  assert.equal(result.grant.binding.recipientId, binding.recipientId);
  assert.equal(result.grant.binding.claimLeaseId, binding.claimLeaseId);
  assert.equal(result.grant.binding.payloadDigest, binding.payloadDigest);
  assert.equal(result.grant.binding.messageId, binding.messageId);
  assert.equal(
    result.grant.binding.registrationGeneration,
    binding.registrationGeneration);
  assert.equal(
    result.grant.binding.accountHomeIdentity, binding.accountHomeIdentity);
  assert.deepEqual(Object.keys(result.grant.binding).sort(), [
    "accountHomeIdentity", "attemptId", "attemptNo", "capabilityVersion",
    "claimLeaseId", "commandId", "deliveryId", "messageId", "nodeId",
    "payloadDigest", "recipientId", "registrationGeneration",
    "registrationId", "routeEpoch", "sessionGeneration",
  ]);
  assert.equal(result.grant.injectPermission.validUntilMs, T0 + 60_000);
  assert.equal(result.provenance.messageId, "local_binding_context");
  assert.equal(result.provenance.claimLeaseId, "s1_grant_renamed:leaseId");
});

test("grant mapping: deleting any S1 binding field holds by name", () => {
  const journalField = {
    recipientAgentId: "recipientId",
    leaseId: "claimLeaseId",
  };
  for (const field of Object.keys(s1Grant().binding)) {
    const grant = s1Grant();
    delete grant.binding[field];
    const result = mapS1GrantToJournalGrant(grant, {
      binding, registration,
    });
    assert.equal(result.ok, false, field);
    assert.equal(
      result.reasonCode,
      `admission_grant_binding_mismatch:${journalField[field] ?? field}`,
      field,
    );
  }
  // Wrong values, unknown fields and malformed scalars also hold.
  const wrong = s1Grant();
  wrong.binding.routeEpoch = 99;
  assert.equal(
    mapS1GrantToJournalGrant(wrong, { binding, registration }).reasonCode,
    "admission_grant_binding_mismatch:routeEpoch");
  const unknown = s1Grant();
  unknown.binding.homeIdentityLocal = "vol1:file42";
  assert.equal(
    mapS1GrantToJournalGrant(unknown, { binding, registration }).reasonCode,
    "admission_grant_binding_mismatch:homeIdentityLocal");
  for (const mutate of [
    (g) => { delete g.admissionId; },
    (g) => { delete g.idempotentReplay; },
    (g) => { delete g.evidenceState; },
    (g) => { g.admittedAt = 12345; },
    (g) => { delete g.injectPermission; },
    (g) => { g.injectPermission.validUntil = null; },
    (g) => {
      g.injectPermission = {
        allowed: false, checkedAt: iso(T0), validUntil: null,
        denialCode: null,
      };
    },
  ]) {
    const grant = s1Grant();
    mutate(grant);
    assert.equal(
      mapS1GrantToJournalGrant(grant, { binding, registration }).reasonCode,
      "admission_grant_malformed");
  }
  // Context-sourced fields missing/different from binding: hold,
  // never invent server-bound values.
  const result = mapS1GrantToJournalGrant(s1Grant(), {
    binding,
    registration: { ...registration, accountHomeIdentity: "acct-other" },
  });
  assert.equal(
    result.reasonCode,
    "admission_grant_context_missing:accountHomeIdentity");
});

test("permission mapping: ISO conversion and contradiction holds", () => {
  assert.deepEqual(mapS1Permission({
    allowed: false, checkedAt: iso(T0), validUntil: null,
    denialCode: "lease_expired",
  }), {
    ok: true,
    permission: {
      allowed: false, checkedAtMs: T0, validUntilMs: null,
      denialCode: "lease_expired",
    },
  });
  for (const bad of [
    null,
    { allowed: true, checkedAt: iso(T0), validUntil: null, denialCode: null },
    {
      allowed: true, checkedAt: iso(T0), validUntil: iso(T0 + 1),
      denialCode: "lease_expired",
    },
    { allowed: "yes", checkedAt: iso(T0), validUntil: null, denialCode: null },
    { allowed: true, checkedAt: "junk", validUntil: iso(T0), denialCode: null },
  ]) {
    assert.equal(mapS1Permission(bad).ok, false);
  }
});

test("admission request mapping: flat S1 shape, anchor dropped", () => {
  const { flat, droppedFields } = mapAdmissionRequestToS1({
    binding: {
      commandId: binding.commandId,
      registrationId: binding.registrationId,
      sessionGeneration: 7,
      routeEpoch: 2,
      claimLeaseId: binding.claimLeaseId,
      payloadDigest: binding.payloadDigest,
      capabilityVersion: 1,
    },
    journalAnchor: { journalId: "j-1", lastSeq: 2 },
  });
  assert.deepEqual(flat, {
    commandId: IDS.commandId,
    registrationId: IDS.registrationId,
    sessionGeneration: 7,
    routeEpoch: 2,
    leaseId: IDS.claimLeaseId,
    payloadDigest: binding.payloadDigest.replace(/^sha256:/, ""),
    capabilityVersion: 1,
  });
  assert.deepEqual(droppedFields, ["journalAnchor"]);
});

test("disposition mapping table: mappable kinds and explicit holds", () => {
  const base = {
    binding: {
      commandId: IDS.commandId,
      registrationId: IDS.registrationId,
      sessionGeneration: 7,
      routeEpoch: 2,
      accountHomeIdentity: "acct-home-a",
      payloadDigest: binding.payloadDigest,
    },
    admissionId: "adm-1",
    outcome: null,
    evidenceId: null,
    receiptRef: null,
    reasonCode: null,
    journalAnchor: {},
  };
  const context = { providerSessionRef: "provider-session-1" };
  const delivered = mapDispositionToEvidence({
    ...base, disposition: "delivered", outcome: "delivered_evidence",
    evidenceId: evidenceIdFor(IDS.commandId),
  }, context);
  assert.equal(delivered.evidence.kind, "accepted_to_session");
  assert.equal(delivered.evidence.sideEffect, "accepted");
  assert.equal(delivered.evidence.providerThreadRef, null);
  assert.match(delivered.evidence.payloadDigest, /^[0-9a-f]{64}$/);

  const refused = mapDispositionToEvidence({
    ...base, disposition: "failed_before_effect",
    outcome: "refused_before_accept", reasonCode: "submit_permit_expired",
  }, context);
  assert.equal(refused.evidence.kind, "refused_before_inject");
  assert.equal(refused.evidence.sideEffect, "none");
  assert.equal(refused.evidence.evidenceId, evidenceIdFor(IDS.commandId));
  assert.equal(refused.evidence.outcomeDetailCode, "submit_permit_expired");

  const failed = mapDispositionToEvidence({
    ...base, disposition: "failed_before_effect",
    outcome: "failed_before_effect",
  }, context);
  assert.equal(failed.evidence.kind, "failed_definite");

  const reconciled = mapDispositionToEvidence({
    ...base, disposition: "reconciled_not_injected",
  }, context);
  assert.equal(reconciled.evidence.kind, "refused_before_inject");

  const holds = [
    [{ ...base, disposition: "deferred", outcome: "waiting_before_accept" },
      "canonical_disposition_unmappable:deferred"],
    [{ ...base, disposition: "aborted_before_effect" },
      "canonical_disposition_unmappable:aborted_before_effect"],
    [{ ...base, disposition: "delivered", outcome: "delivered_evidence" },
      "canonical_evidence_id_missing"],
    [{
      ...base, disposition: "failed_before_effect", admissionId: null,
      reasonCode: "admission_denied",
    }, "canonical_admission_id_missing"],
    [{
      ...base, disposition: "reconciled_not_injected", admissionId: null,
    }, "canonical_admission_id_missing"],
  ];
  for (const [request, reasonCode] of holds) {
    assert.deepEqual(mapDispositionToEvidence(request, context), {
      ok: false, hold: true, reasonCode,
    });
  }
  // Missing provider session context holds instead of inventing one.
  assert.equal(
    mapDispositionToEvidence({
      ...base, disposition: "reconciled_not_injected",
    }, {}).reasonCode,
    "canonical_provider_session_ref_missing");
});

test("wrapper outcome mapping table: submitted alone is ambiguous", () => {
  const rows = [
    [{ outcome: "delivered", code: "delivered", evidence: { evidenceId: "ev-1" }, receipt: { eventId: "rc-1" } },
      { outcome: "delivered_evidence", evidenceId: "ev-1", receiptRef: "rc-1" }],
    [{ outcome: "delivered", code: "delivered" },
      { outcome: "ambiguous", reasonCode: "receipt_missing" }],
    [{ outcome: "submitted", code: "submitted" },
      { outcome: "ambiguous", reasonCode: "submitted_without_receipt" }],
    [{ outcome: "in_doubt", code: "submit_ambiguous" },
      { outcome: "ambiguous", reasonCode: "submit_ambiguous" }],
    [{ outcome: "waiting", code: "thread_busy", provenNotSubmitted: true },
      { outcome: "waiting_before_accept", reasonCode: "thread_busy" }],
    [{ outcome: "waiting", code: "thread_busy", provenNotSubmitted: false },
      { outcome: "ambiguous", reasonCode: "thread_busy" }],
    [{ outcome: "refused", code: "pool_lease_expired", provenNotSubmitted: true },
      { outcome: "refused_before_accept", reasonCode: "pool_lease_expired" }],
    [{ outcome: "retry", code: "transient_not_submitted", provenNotSubmitted: true },
      { outcome: "refused_before_accept", reasonCode: "transient_not_submitted" }],
    [{ outcome: "refused", code: "x", provenNotSubmitted: false },
      { outcome: "ambiguous", reasonCode: "x" }],
    [{ outcome: "ready", code: "ready" },
      { outcome: "protocol_mismatch", reasonCode: "ready" }],
  ];
  for (const [observation, expected] of rows) {
    assert.deepEqual(mapWrapperObservation(observation), expected);
  }
});

test("one authority: consume delegates to journal permit exactly once", async () => {
  let now = T0;
  const authority = new JournalPermitAuthority({ now: () => now });
  const wrapperBinding = permitBinding(
    { recipientId: "recipient-a", generation: 3, threadId: "thread-1" },
    { commandId: IDS.commandId, attemptId: "att-1" },
  );
  const permit = {
    facts: {
      commandId: IDS.commandId, injectStartedSeq: 4,
      validUntilMs: T0 + 10_000,
    },
    isConsumed: false,
    consume(attemptBinding, nowMs) {
      if (this.isConsumed) {
        throw Object.assign(new Error("spent"), {
          code: "submit_permit_consumed",
        });
      }
      if (nowMs >= this.facts.validUntilMs) {
        throw Object.assign(new Error("expired"), {
          code: "submit_permit_expired",
        });
      }
      this.isConsumed = true;
      this.consumedWith = attemptBinding;
    },
  };
  const permitId = authority.bindJournalPermit({
    permit, attemptBinding: binding, wrapperBinding,
    finalGate: async () => ({ ok: true, validUntilMs: T0 + 10_000 }),
  });
  assert.equal(permitId, `journal-permit:${IDS.commandId}:4`);
  assert.deepEqual(authority.issuePermit(), {
    ok: false, code: "submit_permit_replacement_forbidden",
  });
  assert.deepEqual(
    authority.inspectPermit({ permitId: "nope", binding: wrapperBinding }),
    { ok: false, code: "submit_permit_unknown" });
  assert.deepEqual(
    authority.inspectPermit({
      permitId,
      binding: permitBinding(
        { recipientId: "other", generation: 3, threadId: "thread-1" },
        { commandId: IDS.commandId, attemptId: "att-1" },
      ),
    }),
    { ok: false, code: "submit_permit_binding_mismatch" });
  assert.deepEqual(
    authority.inspectPermit({ permitId, binding: wrapperBinding }),
    { ok: true });
  assert.deepEqual(
    await authority.finalGate({ permitId, binding: wrapperBinding }),
    { ok: true, validUntilMs: T0 + 10_000 });
  assert.deepEqual(
    authority.consumePermit({ permitId, binding: wrapperBinding }),
    { ok: true });
  assert.equal(permit.consumedWith, binding);
  assert.deepEqual(
    authority.consumePermit({ permitId, binding: wrapperBinding }),
    { ok: false, code: "submit_permit_consumed" });
  assert.deepEqual(
    authority.inspectPermit({ permitId, binding: wrapperBinding }),
    { ok: false, code: "submit_permit_consumed" });

  // Expired permit: inspect and consume both refuse with journal code.
  const expiredAuthority = new JournalPermitAuthority({ now: () => now });
  const expiredPermit = { ...permit, isConsumed: false };
  const expiredId = expiredAuthority.bindJournalPermit({
    permit: expiredPermit, attemptBinding: binding, wrapperBinding,
    finalGate: async () => ({ ok: true, validUntilMs: T0 + 10_000 }),
  });
  now = T0 + 10_000;
  assert.deepEqual(
    expiredAuthority.inspectPermit({
      permitId: expiredId, binding: wrapperBinding,
    }),
    { ok: false, code: "submit_permit_expired" });
  assert.deepEqual(
    expiredAuthority.consumePermit({
      permitId: expiredId, binding: wrapperBinding,
    }),
    { ok: false, code: "inject_permission_expired" });
  assert.equal(expiredPermit.isConsumed, false);

  // Lane guard: same command+permit joins one task; a different
  // permit for the same command is refused via duplicate().
  const laneAuthority = new JournalPermitAuthority({});
  let taskRuns = 0;
  const task = async () => {
    taskRuns += 1;
    return { outcome: "submitted", provenNotSubmitted: false };
  };
  const args = {
    commandId: IDS.commandId, fingerprint: "fp-1", permitId: "p-1",
    threadKey: "thread-1", task,
    duplicate: () => ({ outcome: "refused", code: "duplicate_command_guard" }),
  };
  const [a, b] = await Promise.all([
    laneAuthority.runSubmit(args), laneAuthority.runSubmit(args),
  ]);
  assert.equal(taskRuns, 1);
  assert.deepEqual(a, b);
  assert.deepEqual(
    await laneAuthority.runSubmit({ ...args, permitId: "p-2" }),
    { outcome: "refused", code: "duplicate_command_guard" });
  assert.equal(taskRuns, 1);
});
