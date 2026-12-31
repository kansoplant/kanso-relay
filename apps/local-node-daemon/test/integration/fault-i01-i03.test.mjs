// Codex integration findings I-01/I-02/I-03 regression tests.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  CONTENT_CIPHERTEXT, FakeS1, IDS, Journal, PAYLOAD, Sidecar, T0,
  deferred, rehearsalBinding, setupRehearsal, until,
} from "./harness.mjs";
import {
  attemptDigestBindingFor, evidenceIdFor, evidencePayloadHashFor,
  mapDispositionToEvidence, serverDeliveryBindingDigestFor,
  sha256DigestOf, validateAttemptDigestBinding,
} from "./adapters.mjs";
import { CodexBWrapper } from "../../src/codex-b/wrapper.mjs";
import {
  MockCodexSeam, makeDelivery, makeRegistration,
} from "../../src/codex-b/mock-seam.mjs";
import { JournalPermitAuthority } from "./adapters.mjs";
import { permitBinding } from "../../src/codex-b/permit-authority.mjs";

const require = createRequire(import.meta.url);

function loadRealS1Types() {
  // Resolve typescript from whichever workspace layout installed
  // it (pnpm per-package, hoisted root, or the daemon package);
  // a hard-coded apps/api/node_modules path breaks under any
  // other layout even though typescript is a declared devDep.
  const tsPath = require.resolve("typescript", {
    paths: [
      "../../../../apps/api/",
      "../../../../packages/local-daemon/",
      "../../../../",
    ].map((rel) => fileURLToPath(new URL(rel, import.meta.url))),
  });
  const ts = require(tsPath);
  const source = fs.readFileSync(
    new URL("../../../../apps/api/src/delivery/delivery.types.ts",
      import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const mod = { exports: {} };
  const stubs = {
    "@nestjs/common": { HttpStatus: { CONFLICT: 409 } },
    "../common/errors": {
      RelayApiError: class extends Error {},
      ValidationError: class extends Error {},
    },
    "../common/validation": {
      isUuid: (value) => /^[0-9a-f-]{36}$/i.test(value),
    },
  };
  const localRequire = (id) => stubs[id] ?? require(id);
  new Function("require", "module", "exports", outputText)(
    localRequire, mod, mod.exports);
  return mod.exports;
}

for (const method of ["loadedThreads", "readThread", "verifyProcess", "rolloutState"]) {
  test(`I-01 revocation during wrapper ${method}: zero send`, async (t) => {
    const ctx = setupRehearsal(t);
    const gate = deferred();
    const original = ctx.seam[method].bind(ctx.seam);
    let entered = false;
    ctx.seam[method] = async (args) => {
      entered = true;
      await gate.promise;
      return original(args);
    };
    const running = ctx.run();
    await until(() => entered, `${method} in flight`);
    assert.equal(ctx.sendCount(), 0);
    ctx.s1.setPermission({ allowed: false, denialCode: "registration_revoked" });
    gate.resolve();
    assert.deepEqual(await running, {
      status: "settled", disposition: "failed_before_effect",
    });
    assert.equal(ctx.sendCount(), 0);
    assert.equal(ctx.ackSpy.count, 0);
    assert.equal(ctx.s1.recheckCalls.length, 2);
    assert.equal(ctx.route.observations[0].code,
      "inject_permission_denied:registration_revoked");
    assert.ok(!ctx.transitions().includes("in_doubt"));
  });
}

test("I-01 permission equality deadline at final gate: zero send", async (t) => {
  const ctx = setupRehearsal(t);
  ctx.pool.lease.expiresAtMs = T0 + 60_000;
  ctx.s1.setPermission({ allowed: true, validUntilMs: T0 + 10_000 });
  const original = ctx.seam.rolloutState.bind(ctx.seam);
  ctx.seam.rolloutState = async (args) => {
    ctx.clock.advance(10_000);
    return original(args);
  };
  assert.deepEqual(await ctx.run(), {
    status: "settled", disposition: "failed_before_effect",
  });
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.ackSpy.count, 0);
  assert.equal(ctx.route.observations[0].code, "inject_permission_expired");
});

test("I-01 revocation during delayed wrapper lane wait: zero send", async () => {
  const sendGate = deferred();
  const seam = new MockCodexSeam({ sendGate: sendGate.promise });
  const registration = makeRegistration();
  const authority = new JournalPermitAuthority({});
  const wrapper = new CodexBWrapper({ seam, authority });
  let allowed = true;
  const bind = (delivery, seq) => authority.bindJournalPermit({
    permit: {
      facts: { commandId: delivery.commandId, injectStartedSeq: seq,
        validUntilMs: Date.now() + 60_000 },
      isConsumed: false,
      consume() { this.isConsumed = true; },
    },
    attemptBinding: {},
    wrapperBinding: permitBinding(registration, delivery),
    finalGate: async () => allowed
      ? { ok: true, validUntilMs: Date.now() + 60_000 }
      : { ok: false, code: "inject_permission_denied:registration_revoked" },
  });
  const first = makeDelivery();
  const second = makeDelivery({
    commandId: "cmd-2", attemptId: "att-2", messageId: "msg-2",
    correlationId: "corr:cmd-2", evidenceId: "ev:cmd-2",
  });
  const firstRun = wrapper.submit({
    registration, delivery: first, permitId: bind(first, 4),
  });
  await until(
    () => seam.calls.some((call) => call.name === "sendIfLoaded"),
    "first send in lane");
  const secondRun = wrapper.submit({
    registration, delivery: second, permitId: bind(second, 5),
  });
  allowed = false;
  sendGate.resolve();
  assert.equal((await firstRun).outcome, "submitted");
  const refused = await secondRun;
  assert.equal(refused.outcome, "refused");
  assert.equal(refused.code, "inject_permission_denied:registration_revoked");
  assert.equal(
    seam.calls.filter((call) => call.name === "sendIfLoaded").length, 1);
});

test("I-02 real S1 digest/hash cross adapter; digests stay distinct", async (t) => {
  const real = loadRealS1Types();
  const binding = rehearsalBinding();
  const serverDigest = real.expectedPayloadDigest({
    messageId: binding.messageId,
    deliveryId: binding.deliveryId,
    attemptId: binding.attemptId,
    recipientAgentId: binding.recipientId,
    contentCiphertext: CONTENT_CIPHERTEXT,
  });
  assert.equal(serverDigest, serverDeliveryBindingDigestFor({
    messageId: binding.messageId, deliveryId: binding.deliveryId,
    attemptId: binding.attemptId, recipientId: binding.recipientId,
    contentCiphertext: CONTENT_CIPHERTEXT,
  }));
  assert.equal(binding.payloadDigest, `sha256:${serverDigest}`);
  const digestBinding = attemptDigestBindingFor(binding, PAYLOAD);
  assert.equal(digestBinding.serverDeliveryBindingDigest, serverDigest);
  assert.equal(digestBinding.submittedContentDigest, sha256DigestOf(PAYLOAD));
  assert.notEqual(
    digestBinding.serverDeliveryBindingDigest,
    digestBinding.submittedContentDigest.replace(/^sha256:/, ""));
  assert.equal(validateAttemptDigestBinding(binding, PAYLOAD, digestBinding), true);
  assert.equal(validateAttemptDigestBinding(binding, "other", digestBinding), false);

  const ctx = setupRehearsal(t);
  assert.deepEqual(await ctx.run(), { status: "settled", disposition: "delivered" });
  const [record] = [...ctx.s1.evidenceById.values()];
  assert.equal(record.evidence.payloadDigest, serverDigest);
  assert.equal(record.hash, real.evidencePayloadHash(record.evidence));
  assert.equal(record.hash, evidencePayloadHashFor(record.evidence));

  // FakeS1 does not echo a plaintext digest substituted by the node.
  const wrong = setupRehearsal(t);
  wrong.binding = rehearsalBinding({ payloadDigest: sha256DigestOf(PAYLOAD) });
  assert.deepEqual(await wrong.run(wrong.binding), { status: "hold_unknown" });
  assert.equal(wrong.sendCount(), 0);
});

test("I-03 clock-advanced canonical response loss replays identical payload", async (t) => {
  const ctx = setupRehearsal(t);
  ctx.s1.confirmScript = ["throw"];
  assert.deepEqual(await ctx.run(), {
    status: "canonical_pending", disposition: "delivered",
  });
  const [first] = [...ctx.s1.evidenceById.values()];
  ctx.clock.advance(60_000);
  assert.deepEqual(await ctx.sidecar.resumeCanonical(IDS.commandId), {
    status: "settled", disposition: "delivered",
  });
  const [second] = [...ctx.s1.evidenceById.values()];
  assert.equal(second.evidence.observedAt, first.evidence.observedAt);
  assert.equal(second.hash, first.hash);
  assert.equal(ctx.s1.canonicalCalls.length, 2);
  assert.equal(ctx.sendCount(), 1);
});

test("I-03 retained canonical payload survives restart; conflict holds", async (t) => {
  const ctx = setupRehearsal(t);
  ctx.s1.confirmScript = ["unknown"];
  assert.deepEqual(await ctx.run(), {
    status: "canonical_pending", disposition: "delivered",
  });
  const [first] = [...ctx.s1.evidenceById.values()];
  ctx.clock.advance(120_000);
  ctx.journal.close();
  const journal = Journal.open(ctx.journalOptions);
  t.after(() => { try { journal.close(); } catch { /* closed */ } });
  const s1 = new FakeS1({
    clock: ctx.clock, registration: ctx.registration,
    canonicalStorePath: ctx.canonicalStorePath,
  });
  const sidecar = new Sidecar({
    registration: ctx.registration, journal, pool: ctx.pool,
    admission: s1, preflight: ctx.preflight, route: ctx.route,
    canonical: s1, nowMs: ctx.clock.now,
  });
  assert.deepEqual(await sidecar.resumeCanonical(IDS.commandId), {
    status: "settled", disposition: "delivered",
  });
  const [retained] = [...s1.evidenceById.values()];
  assert.equal(retained.evidence.observedAt, first.evidence.observedAt);
  assert.equal(retained.hash, first.hash);

  const conflict = await s1.confirm({
    binding: {
      commandId: IDS.commandId, registrationId: IDS.registrationId,
      sessionGeneration: 7, routeEpoch: 2,
      accountHomeIdentity: "acct-home-a",
      payloadDigest: ctx.binding.payloadDigest,
    },
    admissionId: first.evidence.admissionId,
    disposition: "failed_before_effect",
    outcome: "refused_before_accept",
    evidenceId: evidenceIdFor(IDS.commandId),
    receiptRef: null, reasonCode: "changed", journalAnchor: {},
  });
  assert.equal(conflict, "unknown");
  assert.equal(s1.conflicts.length, 1);
  assert.equal(
    mapDispositionToEvidence({
      binding: {
        commandId: IDS.commandId, registrationId: IDS.registrationId,
        sessionGeneration: 7, routeEpoch: 2,
        accountHomeIdentity: "acct-home-a",
        payloadDigest: ctx.binding.payloadDigest,
      },
      admissionId: first.evidence.admissionId,
      disposition: "delivered", outcome: "delivered_evidence",
      evidenceId: evidenceIdFor(IDS.commandId),
      receiptRef: null, reasonCode: null, journalAnchor: {},
    }, { providerSessionRef: "provider-session-1",
      observedAtIso: first.evidence.observedAt }).evidence.observedAt,
    first.evidence.observedAt);
});

// I-01-R1: malformed/contradictory FINAL (second) recheck response.
// The first recheck is valid so the journal gate passes; only the
// final gate sees the bad response, so these cannot pass via the
// earlier gate. All must fail closed: 0 sends, 0 ACK.
const MALFORMED_FINAL_PERMISSIONS = [
  ["truthy string allowed with denial", {
    allowed: "false", checkedAtMs: Number.NaN,
    validUntilMs: T0 + 60_000, denialCode: "registration_revoked",
  }],
  ["allowed with denial code", {
    allowed: true, checkedAtMs: T0,
    validUntilMs: T0 + 60_000, denialCode: "registration_revoked",
  }],
  ["allowed with NaN checkedAtMs", {
    allowed: true, checkedAtMs: Number.NaN,
    validUntilMs: T0 + 60_000, denialCode: null,
  }],
  ["allowed without deadline", {
    allowed: true, checkedAtMs: T0, validUntilMs: null, denialCode: null,
  }],
  ["denied without denial code", {
    allowed: false, checkedAtMs: T0, validUntilMs: null, denialCode: null,
  }],
  ["empty response", {}],
  ["null response", null],
];
for (const [label, malformed] of MALFORMED_FINAL_PERMISSIONS) {
  test(`I-01-R1 final recheck malformed (${label}): zero send`, async (t) => {
    const ctx = setupRehearsal(t);
    let calls = 0;
    ctx.s1.recheckScript = async () => {
      calls += 1;
      if (calls === 1) {
        return {
          allowed: true, checkedAtMs: T0,
          validUntilMs: T0 + 60_000, denialCode: null,
        };
      }
      return malformed;
    };
    assert.deepEqual(await ctx.run(), {
      status: "settled", disposition: "failed_before_effect",
    });
    assert.equal(ctx.sendCount(), 0);
    assert.equal(ctx.ackSpy.count, 0);
    assert.equal(ctx.s1.recheckCalls.length, 2);
    assert.equal(ctx.route.observations[0].code, "inject_permission_unknown");
  });
}

test("I-01-R1 final recheck well-formed denial still denied code", async (t) => {
  const ctx = setupRehearsal(t);
  let calls = 0;
  ctx.s1.recheckScript = async () => {
    calls += 1;
    if (calls === 1) {
      return {
        allowed: true, checkedAtMs: T0,
        validUntilMs: T0 + 60_000, denialCode: null,
      };
    }
    return {
      allowed: false, checkedAtMs: T0, validUntilMs: null,
      denialCode: "registration_revoked",
    };
  };
  assert.deepEqual(await ctx.run(), {
    status: "settled", disposition: "failed_before_effect",
  });
  assert.equal(ctx.sendCount(), 0);
  assert.equal(ctx.ackSpy.count, 0);
  assert.equal(ctx.route.observations[0].code,
    "inject_permission_denied:registration_revoked");
});

// I-03-R1: retain-persistence failure must not publish the cache.
// Storage recovery then response loss then restart must still replay
// the byte-identical original payload against server evidence that
// survived independently of the client cache. One send throughout.
test("I-03-R1 retain failure, recovery, response loss, restart", async (t) => {
  const ctx = setupRehearsal(t);
  ctx.s1.canonicalStorePath =
    `${ctx.canonicalStorePath}.missing-dir/store.json`;
  assert.deepEqual(await ctx.run(), {
    status: "canonical_pending", disposition: "delivered",
  });
  assert.equal(ctx.sendCount(), 1);
  assert.equal(ctx.s1.evidenceById.size, 0);
  assert.equal(ctx.s1.canonicalPayloads.size, 0);
  assert.equal(fs.existsSync(ctx.canonicalStorePath), false);

  // Storage recovers; server accepts but the response is lost. The
  // retry must persist the retained payload BEFORE confirming.
  ctx.s1.canonicalStorePath = ctx.canonicalStorePath;
  ctx.s1.confirmScript = ["throw"];
  assert.deepEqual(await ctx.sidecar.resumeCanonical(IDS.commandId), {
    status: "canonical_pending", disposition: "delivered",
  });
  assert.equal(ctx.s1.evidenceById.size, 1);
  assert.equal(ctx.s1.canonicalPayloads.size, 1);
  assert.equal(fs.existsSync(ctx.canonicalStorePath), true);
  const [accepted] = [...ctx.s1.evidenceById.values()];

  // Clock advances; client restarts; server evidence map is preserved
  // independently of the client cache.
  ctx.clock.advance(120_000);
  ctx.journal.close();
  const journal = Journal.open(ctx.journalOptions);
  t.after(() => { try { journal.close(); } catch { /* closed */ } });
  const s1 = new FakeS1({
    clock: ctx.clock, registration: ctx.registration,
    canonicalStorePath: ctx.canonicalStorePath,
  });
  s1.evidenceById = ctx.s1.evidenceById;
  const sidecar = new Sidecar({
    registration: ctx.registration, journal, pool: ctx.pool,
    admission: s1, preflight: ctx.preflight, route: ctx.route,
    canonical: s1, nowMs: ctx.clock.now,
  });
  assert.deepEqual(await sidecar.resumeCanonical(IDS.commandId), {
    status: "settled", disposition: "delivered",
  });
  const [replayed] = [...s1.evidenceById.values()];
  assert.equal(replayed.evidence.observedAt, accepted.evidence.observedAt);
  assert.equal(replayed.hash, accepted.hash);
  assert.equal(s1.conflicts.length, 0);
  assert.equal(ctx.sendCount(), 1);
});
