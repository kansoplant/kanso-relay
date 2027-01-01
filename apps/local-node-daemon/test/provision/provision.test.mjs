// Provision (plan v0.5 §7): machine setup only — protected
// dirs, helper digest pin, credential references only,
// non-runtime setup manifest, idempotent/resumable, spawns
// nothing, no runtime config/journal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProvision } from "../../src/provision/provision.mjs";
import {
  validateSetupSpec,
} from "../../src/provision/setup-spec.mjs";
import {
  SIM_OWNER_SID, makeWindowsFixture, provisionDepsForHost,
} from "../fixtures/windows-protector.mjs";

const RECIPIENT = "70b9cac4-88d0-4153-bbda-65fc6032b564";
const sha = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;

function setup(t, mutate = null) {
  const base = fs.mkdtempSync(join(tmpdir(), "provision-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const helperPath = join(base, "helper.bin");
  fs.writeFileSync(helperPath, "simulated-helper-bytes");
  const dpapiPath = join(base, "agent-token.dpapi");
  fs.writeFileSync(dpapiPath, "SIMULATED-DPAPI-CIPHERTEXT");
  const spec = {
    schemaVersion: 1,
    kind: "local_node_daemon_setup_spec",
    stateRoot: join(base, "state"),
    recipientAgentId: RECIPIENT,
    helper: { path: helperPath, sha256: sha("simulated-helper-bytes") },
    credentials: {
      agentTokenRef: { kind: "dpapi-file", path: dpapiPath },
      nodeTokenRef: { kind: "env", name: "KANSO_NODE_TOKEN" },
    },
  };
  mutate?.(spec, { base, helperPath, dpapiPath });
  return { base, spec, helperPath, dpapiPath };
}

test("provision completes machine setup only, no runtime artifacts", (t) => {
  const { spec } = setup(t);
  const result = runProvision(spec, {
    env: { KANSO_NODE_TOKEN: "simulated-node-secret" },
    ...provisionDepsForHost(spec),
  });
  assert.equal(result.complete, true);
  assert.deepEqual(result.blockers, []);
  assert.equal(result.manifest.kind, "local_node_daemon_setup_manifest");
  assert.equal(result.manifest.runtime, false);
  for (const dir of ["bindings", "config", "config/revisions", "credentials"]) {
    assert.ok(fs.statSync(join(spec.stateRoot, dir)).isDirectory(), dir);
  }
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(spec.stateRoot).mode & 0o077, 0);
    assert.equal(result.manifest.protection.mode, "posix_0700");
  }
  // No runtime config, journal, anchor or registration exists.
  assert.equal(fs.existsSync(join(spec.stateRoot, "config", "manifest.json")), false);
  assert.deepEqual(fs.readdirSync(join(spec.stateRoot, "bindings")), []);
  const manifestText = fs.readFileSync(
    join(spec.stateRoot, "setup-manifest.json"), "utf8");
  assert.ok(!manifestText.includes("simulated-node-secret"));
  assert.ok(!manifestText.includes("SIMULATED-DPAPI-CIPHERTEXT"));
  const refs = result.manifest.steps.credential_references;
  assert.equal(refs.agentTokenRef.kind, "dpapi-file");
  assert.equal(refs.agentTokenRef.present, true);
  assert.ok(!JSON.stringify(refs).includes("agent-token.dpapi"));
  assert.deepEqual(refs.nodeTokenRef,
    { kind: "env", name: "KANSO_NODE_TOKEN", present: true });
  assert.equal(result.manifest.steps.helper_pin.matches, true);
});

test("provision is idempotent and resumable from partial failure", (t) => {
  const { spec, helperPath } = setup(t, (s) => {
    s.helper.sha256 = sha("other-bytes");
  });
  const first = runProvision(spec, { env: {}, ...provisionDepsForHost(spec) });
  assert.equal(first.complete, false);
  assert.deepEqual(first.blockers, ["helper_hash_mismatch"]);
  assert.equal(first.manifest.steps.helper_pin.state, "failed");
  assert.equal(first.manifest.steps.directories.state, "done");
  // Fix the pinned bytes in place; same spec resumes and completes.
  fs.writeFileSync(helperPath, "other-bytes");
  const second = runProvision(spec, { env: {}, ...provisionDepsForHost(spec) });
  assert.equal(second.complete, true);
  assert.equal(second.resumed, true);
  const third = runProvision(spec, { env: {}, ...provisionDepsForHost(spec) });
  assert.equal(third.complete, true);
  assert.equal(third.manifest.createdAtMs, first.manifest.createdAtMs);
});

test("kill between steps leaves a resumable partial manifest", (t) => {
  const { spec } = setup(t);
  const crashed = runProvision(spec, {
    env: {}, ...provisionDepsForHost(spec),
    beforeStep: (step) => {
      if (step === "helper_pin") {
        const e = new Error("simulated_kill"); e.code = "simulated_kill";
        throw e;
      }
    },
  });
  assert.equal(crashed.complete, false);
  assert.equal(crashed.manifest.steps.directories.state, "done");
  const resumed = runProvision(spec, { env: {}, ...provisionDepsForHost(spec) });
  assert.equal(resumed.complete, true);
});

test("changed spec, corrupt manifest and active binding are refused", (t) => {
  const { spec } = setup(t);
  assert.equal(runProvision(spec, { env: {}, ...provisionDepsForHost(spec) }).complete, true);
  const changed = runProvision(
    { ...spec, recipientAgentId: "55555555-5555-4555-8555-555555555555" },
    { env: {}, ...provisionDepsForHost(spec) });
  assert.deepEqual(changed.blockers, ["provision_spec_changed"]);
  // A finalized binding (journal namespace present) refuses re-provision.
  fs.mkdirSync(join(spec.stateRoot, "bindings",
    "55555555-5555-4555-8555-555555555555"), { recursive: true });
  const active = runProvision(spec, { env: {}, ...provisionDepsForHost(spec) });
  assert.deepEqual(active.blockers, ["provision_binding_active"]);
  fs.rmSync(join(spec.stateRoot, "bindings"), { recursive: true });
  fs.mkdirSync(join(spec.stateRoot, "bindings"));
  fs.writeFileSync(join(spec.stateRoot, "setup-manifest.json"), "{nope");
  const corrupt = runProvision(spec, { env: {}, ...provisionDepsForHost(spec) });
  assert.deepEqual(corrupt.blockers, ["provision_manifest_corrupt"]);
});

test("windows without qualified creation boundary fails closed, creates nothing", (t) => {
  const { spec } = setup(t);
  spec.aclOwnerSid = SIM_OWNER_SID;
  const unprotected = runProvision(spec, { env: {}, platform: "win32" });
  assert.equal(unprotected.complete, false);
  assert.ok(unprotected.blockers.includes(
    "windows_protected_path_unavailable"));
  // Finding 6: no plain-created state root left behind to be
  // tightened later; creation itself is the boundary.
  assert.equal(fs.existsSync(spec.stateRoot), false);
  // A protectPath ACL applier alone is not the boundary
  // either: mkdir-then-tighten would leave an unprotected
  // race window, so without inspector+durability creation it
  // still fails closed and creates nothing.
  const fixture = makeWindowsFixture();
  const unverified = runProvision(spec, {
    env: {}, platform: "win32", protectPath: fixture.protectPath,
  });
  assert.equal(unverified.complete, false);
  assert.ok(unverified.blockers.includes(
    "windows_protected_path_unavailable"));
  assert.equal(fs.existsSync(spec.stateRoot), false);
});

test("windows simulated protector+inspector+durability completes provision", (t) => {
  const { spec } = setup(t);
  spec.aclOwnerSid = SIM_OWNER_SID;
  const fixture = makeWindowsFixture();
  const done = runProvision(spec, {
    env: {}, platform: "win32",
    protectPath: fixture.protectPath,
    inspector: fixture.inspector,
    durabilityBinding: fixture.durabilityBinding,
  });
  assert.equal(done.complete, true, JSON.stringify(done.blockers));
  assert.equal(done.manifest.protection.mode, "acl_applied_verified");
  assert.ok(fixture.protectedPaths.includes(spec.stateRoot));
  assert.ok(fixture.createdPaths.includes(spec.stateRoot));
  assert.ok(fixture.createdPaths.includes(
    join(spec.stateRoot, "bindings")));
  assert.ok(fs.existsSync(join(spec.stateRoot, "setup-manifest.json")));
});

test("setup spec rejects secrets, placeholders and unknown keys", (t) => {
  const { spec } = setup(t);
  assert.throws(() => validateSetupSpec({ ...spec, agentToken: "raw" }),
    /setup_spec_unsupported/);
  assert.throws(() => validateSetupSpec({
    ...spec,
    credentials: { ...spec.credentials, nodeTokenRef: { kind: "env", name: "REPLACE_ME" } },
  }), /config_placeholder_rejected|setup_spec_invalid/);
  assert.throws(() => validateSetupSpec({ ...spec, stateRoot: "relative" }),
    /setup_spec_invalid/);
  assert.throws(() => validateSetupSpec({ ...spec, schemaVersion: 2 }),
    /setup_spec_unsupported/);
});

test("provision module spawns nothing", () => {
  const source = fs.readFileSync(
    new URL("../../src/provision/provision.mjs", import.meta.url), "utf8");
  assert.ok(!/from "node:child_process"|spawnSync|execFile|execSync/
    .test(source));
});
