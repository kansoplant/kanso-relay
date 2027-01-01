// Lifecycle, registry manifest, proof and child-adapter tests
// (plan v0.5 §2/§4). Simulated only.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  LifecycleState as S, RuntimeRegistry, canTransition,
  createLaunchRecord, transitionRecord, validateRequested,
  buildOwnedLaunchAck, validateOwnedLaunchAck,
  createDefaultChildAdapter, buildSpawnSpec,
} from "../../src/runtime/index.mjs";
import { requested } from "./harness.mjs";
import { registryOptionsForHost }
  from "../fixtures/windows-protector.mjs";

const digest = "a".repeat(64);
const record = () => createLaunchRecord({
  launchId: "launch-1", localSessionSequence: 1,
  requested: validateRequested(requested()),
  configDigest: digest, nowMs: 1000,
});

test("lifecycle forward path and failure settlement only", () => {
  const pathStates = [S.LEASE_ACQUIRED, S.CHILD_CREATED,
    S.THREAD_ACKNOWLEDGED, S.REGISTERED, S.ACTIVE, S.RETIRING,
    S.CLOSED];
  let r = record();
  for (const to of pathStates) r = transitionRecord(r, to, {}, 2000);
  assert.equal(r.state, S.CLOSED);
  assert.equal(canTransition(S.ACTIVE, S.CHILD_CREATED), false);
  assert.equal(canTransition(S.FAILED, S.ACTIVE), false);
  assert.equal(canTransition(S.SPAWN_INTENT, S.ACTIVE), false);
  assert.throws(() => transitionRecord(record(), S.ACTIVE, {}, 1),
    /runtime_transition_invalid/);
  // Identity/requested facts cannot be rewritten by a patch.
  assert.throws(() => transitionRecord(record(), S.LEASE_ACQUIRED,
    { requested: {} }, 1), /runtime_transition_invalid/);
});

test("requested validation refuses secrets and unknown fields", () => {
  assert.throws(() => validateRequested(
    requested({ leaseToken: "x" })), /runtime_requested_invalid/);
  assert.throws(() => validateRequested(
    requested({ model: "" })), /runtime_requested_invalid/);
  const r = record();
  assert.equal(r.accepted, null); // requested never copied to accepted
  assert.equal(r.requested.model, "sim-model");
});

test("owned_launch_ack validator binds launch/thread, no provenance claim", () => {
  const proof = buildOwnedLaunchAck({
    launchId: "launch-1",
    child: { pid: 9, creationIdentity: "c1", jobAssigned: true },
    threadId: "thread-1", loadedThreadIds: ["thread-1"],
    requested: requested(), nowMs: 5000,
  });
  assert.equal(proof.type, "owned_launch_ack");
  assert.equal(proof.effectiveSettings, "not_observed");
  assert.equal(validateOwnedLaunchAck(proof,
    { launchId: "launch-1", threadId: "thread-1" }).ok, true);
  assert.equal(validateOwnedLaunchAck(proof,
    { threadId: "other" }).ok, false);
  assert.equal(validateOwnedLaunchAck(
    { ...proof, envProvenance: "verified" }).ok, false);
  assert.equal(validateOwnedLaunchAck(
    { ...proof, effectiveSettings: "observed" }).ok, false);
  assert.equal(validateOwnedLaunchAck(
    { ...proof, threadLoaded: false }).ok, false);
});

function tmpRegistry() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-reg-"));
  return { dir, registry: new RuntimeRegistry(dir, registryOptionsForHost()) };
}

test("registry manifest publish/read, sequence monotonic durable", () => {
  const { dir, registry } = tmpRegistry();
  assert.equal(registry.read().revision, 0);
  assert.equal(registry.isClaimable("x"), false);
  const mint = (reg, id) => reg.mintLaunch({
    agentId: "agent-1", launchId: id, nowMs: 1000,
    buildRecord: ({ launchId, localSessionSequence }) =>
      createLaunchRecord({ launchId, localSessionSequence,
        requested: validateRequested(requested()),
        configDigest: digest, nowMs: 1000 }),
  });
  const lock = registry.acquireLock();
  assert.equal(mint(registry, "l1").localSessionSequence, 1);
  assert.equal(mint(registry, "l2").localSessionSequence, 2);
  lock.release();
  // Fresh reader over same dir: counter never resets.
  const reopened = new RuntimeRegistry(dir, registryOptionsForHost());
  const lock2 = reopened.acquireLock();
  assert.equal(mint(reopened, "l3").localSessionSequence, 3);
  assert.equal(reopened.snapshot().counters["agent-1"], 3);
  assert.throws(() => mint(reopened, "l3"),
    /registry_sequence_unavailable/);
  lock2.release();
});

test("mixed revision is never claimable; crash mid-publish keeps prior", () => {
  const { dir, registry } = tmpRegistry();
  registry.acquireLock();
  const r = registry.mintLaunch({
    agentId: "agent-1", launchId: "l1", nowMs: 1000,
    buildRecord: ({ launchId, localSessionSequence }) =>
      createLaunchRecord({ launchId, localSessionSequence,
        requested: validateRequested(requested()),
        configDigest: digest, nowMs: 1000 }),
  });
  let active = r;
  for (const to of [S.LEASE_ACQUIRED, S.CHILD_CREATED,
    S.THREAD_ACKNOWLEDGED, S.REGISTERED, S.ACTIVE]) {
    active = transitionRecord(active, to, {}, 2000);
    registry.saveLaunch(active, 2000);
  }
  assert.equal(registry.isClaimable("l1"), true);
  const rev = registry.read().revision;
  // Orphan partial next revision (crash before manifest rename):
  // previous manifest stays authoritative.
  fs.mkdirSync(path.join(dir, "revisions", String(rev + 1)),
    { recursive: true });
  fs.writeFileSync(path.join(dir, "revisions", String(rev + 1),
    "registry.json"), "{}");
  assert.equal(registry.read().revision, rev);
  assert.equal(registry.isClaimable("l1"), true);
  // Tampered committed file: digest mismatch, not claimable.
  fs.writeFileSync(path.join(dir, "revisions", String(rev),
    "registry.json"), "{}");
  const read = registry.read();
  assert.equal(read.ok, false);
  assert.equal(read.code, "registry_mixed_revision");
  assert.equal(registry.isClaimable("l1"), false);
  assert.throws(() => registry.mintLaunch({
    agentId: "agent-1", launchId: "l9", nowMs: 1,
    buildRecord: () => r }), /registry_mixed_revision/);
});

test("single-supervisor lock fails closed for second holder", () => {
  const { dir, registry } = tmpRegistry();
  const lock = registry.acquireLock();
  assert.throws(() => new RuntimeRegistry(dir, registryOptionsForHost()).acquireLock(),
    /registry_supervisor_locked/);
  lock.release();
  const lock2 = new RuntimeRegistry(dir, registryOptionsForHost()).acquireLock();
  lock2.release();
});

test("default child adapter fails closed on every platform", async () => {
  for (const platform of ["win32", "linux", "darwin"]) {
    await assert.rejects(
      createDefaultChildAdapter({ platform }).createSuspended({}),
      /child_adapter_unavailable/);
  }
});

test("spawn spec requires absolute paths, env is scrubbed + pinned", () => {
  assert.throws(() => buildSpawnSpec({
    requested: requested({ executable: "codex" }),
    args: ["app-server"], sourceEnv: {} }), /child_spec_invalid/);
  const spec = buildSpawnSpec({
    requested: requested(), args: ["app-server"],
    sourceEnv: { PATH: "/usr/bin", SECRET_X: "nope",
      OPENAI_API_KEY: "nope" },
  });
  assert.equal(spec.env.CODEX_HOME, "/sim/codex-home");
  assert.equal(spec.env.CODEX_SQLITE_HOME, "/sim/codex-home");
  assert.equal(JSON.stringify(spec.env).includes("nope"), false);
});
