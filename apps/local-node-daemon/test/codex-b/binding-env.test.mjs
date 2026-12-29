import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Code,
  assertSeamSurface,
  buildCleanEnv,
  checkExistingProcessEnv,
  isValidHomeBareName,
  makeDelivery,
  makeRegistration,
  policyMatches,
  sha256Digest,
  validateDelivery,
  validateRegistration,
  MockCodexSeam,
} from "../../src/codex-b/index.mjs";

describe("home bare name", () => {
  it("accepts bare names and refuses paths or traversal", () => {
    assert.equal(isValidHomeBareName(".codex"), true);
    assert.equal(isValidHomeBareName(".codex-2"), true);
    for (const bad of ["", "..", ".codex/../x", "/home/u/.codex-2", ".codex\\2", "codex-2"]) {
      assert.equal(isValidHomeBareName(bad), false, bad);
    }
  });
});

describe("registration validation", () => {
  it("accepts a complete registration", () => {
    assert.deepEqual(validateRegistration(makeRegistration()), { ok: true });
  });

  it("refuses missing binding fields instead of guessing", () => {
    for (const patch of [
      { recipientId: "" },
      { generation: 0 },
      { provider: "other" },
      { threadId: "" },
      { homeIdentity: "" },
      { workspaceCwd: "" },
    ]) {
      assert.equal(validateRegistration(makeRegistration(patch)).ok, false);
    }
  });

  it("refuses an expired Pool lease", () => {
    const r = makeRegistration({
      poolLease: { leaseId: "l", epoch: 1, expiresAt: Date.now() - 1 },
    });
    assert.equal(validateRegistration(r).code, Code.LEASE_EXPIRED);
  });

  it("requires correlation marker and a digest of the exact payload", () => {
    const registration = makeRegistration();
    assert.deepEqual(validateDelivery(registration, makeDelivery()), { ok: true });
    for (const delivery of [
      makeDelivery({ correlationId: "" }),
      makeDelivery({ payloadDigest: sha256Digest("other payload") }),
      makeDelivery({ payloadDigest: "sha256:abc" }),
      // Payload changed after the digest was computed.
      { ...makeDelivery(), payload: "tampered payload" },
    ]) {
      assert.equal(validateDelivery(registration, delivery).ok, false);
    }
  });

  it("blocks an unlisted model before any inject", () => {
    const r = makeRegistration({ model: "model-unsupported" });
    assert.equal(validateRegistration(r).code, Code.MODEL_NOT_ALLOWED);
  });
});

describe("clean env", () => {
  it("removes credential overrides and pins both home variables", () => {
    const registration = makeRegistration();
    const { env, cwd, removedNames } = buildCleanEnv(
      {
        OPENAI_API_KEY: "simulated",
        CODEX_API_KEY: "simulated",
        CODEX_ACCESS_TOKEN: "simulated",
        CODEX_HOME: "/elsewhere",
        PATH: "/usr/bin",
      },
      registration,
    );
    assert.equal(env.CODEX_HOME, registration.homeRealPath);
    assert.equal(env.CODEX_SQLITE_HOME, registration.homeRealPath);
    assert.equal(env.PATH, "/usr/bin");
    assert.deepEqual(removedNames.sort(), [
      "CODEX_ACCESS_TOKEN",
      "CODEX_API_KEY",
      "OPENAI_API_KEY",
    ]);
    for (const name of removedNames) assert.equal(Object.hasOwn(env, name), false);
    assert.equal(cwd, registration.workspaceCwd);
  });

  it("requires positive env provenance to join an existing process", () => {
    const registration = makeRegistration();
    const clean = {
      CODEX_HOME: registration.homeRealPath,
      CODEX_SQLITE_HOME: registration.homeRealPath,
    };
    assert.deepEqual(checkExistingProcessEnv(clean, registration, "verified"), {
      ok: true,
    });
    // Unknown/error/missing provenance refuses even a clean env map.
    for (const provenance of [undefined, null, "unknown", "error", "assumed"]) {
      assert.equal(
        checkExistingProcessEnv(clean, registration, provenance).code,
        Code.ENV_PROVENANCE_UNKNOWN,
        String(provenance),
      );
    }
    assert.equal(
      checkExistingProcessEnv({ ...clean, OPENAI_API_KEY: "x" }, registration, "verified").code,
      Code.ENV_OVERRIDE_PRESENT,
    );
    assert.equal(
      checkExistingProcessEnv(null, registration, "verified").code,
      Code.ENV_UNREADABLE,
    );
    assert.equal(
      checkExistingProcessEnv({ CODEX_HOME: "/other" }, registration, "verified").code,
      Code.ENV_UNREADABLE,
    );
  });
});

describe("policy and seam surface", () => {
  it("requires exact policy match, never widened", () => {
    const { policy } = makeRegistration();
    assert.equal(policyMatches(policy, { ...policy }), true);
    assert.equal(policyMatches(policy, { ...policy, networkAccess: true }), false);
    assert.equal(policyMatches(policy, { ...policy, sandbox: "fullAccess" }), false);
    assert.equal(policyMatches(policy, null), false);
  });

  it("accepts the mock seam and rejects denied capabilities", () => {
    assert.ok(assertSeamSurface(new MockCodexSeam()));
    const seam = new MockCodexSeam();
    seam.steer = async () => {};
    assert.throws(() => assertSeamSurface(seam), /denied capability: steer/);
    assert.throws(() => assertSeamSurface({}), /missing required port/);
  });
});
