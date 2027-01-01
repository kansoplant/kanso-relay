// Launcher config schema: versioned, unknown version/key fails
// closed, REPLACE_* rejected, secrets by reference only, and the
// JSON Schema contract stays in sync with the validator.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  LAUNCHER_SCHEMA_KEYS, validateLauncherConfig,
} from "../../src/launcher/config-schema.mjs";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { ENV, setupLauncher } from "./fixtures.mjs";

function validLauncher(t) {
  const { rawConfig } = setupLauncher(t);
  return structuredClone(rawConfig.composition.launcher);
}

const codeOf = (fn) => {
  try { fn(); } catch (err) { return err.code; }
  return null;
};

test("valid launcher config validates and freezes", (t) => {
  const cfg = validateLauncherConfig(validLauncher(t));
  assert.equal(cfg.schemaVersion, 1);
  assert.equal(cfg.binding.status, "approved");
  assert.equal(cfg.pool.credentialRef.kind, "env");
  assert.ok(Object.isFrozen(cfg));
  assert.equal(validateLauncherConfig(undefined), null);
});

test("unknown schemaVersion or key fails closed", (t) => {
  const v2 = validLauncher(t);
  v2.schemaVersion = 2;
  assert.equal(codeOf(() => validateLauncherConfig(v2)),
    "config_schema_unsupported");
  const extra = validLauncher(t);
  extra.surprise = true;
  assert.equal(codeOf(() => validateLauncherConfig(extra)),
    "config_schema_unsupported");
  const nested = validLauncher(t);
  nested.helper.extra = 1;
  assert.equal(codeOf(() => validateLauncherConfig(nested)),
    "config_schema_unsupported");
  const refExtra = validLauncher(t);
  refExtra.credentials.agentTokenRef.value = "secret";
  assert.equal(codeOf(() => validateLauncherConfig(refExtra)),
    "config_schema_unsupported");
});

test("REPLACE_* placeholders are rejected anywhere", (t) => {
  const raw = validLauncher(t);
  raw.helper.path = "REPLACE_WITH_HELPER_PATH";
  assert.equal(codeOf(() => validateLauncherConfig(raw)),
    "config_placeholder_rejected");
  const nested = validLauncher(t);
  nested.pool.endpoint = "https://REPLACE_POOL_HOST";
  assert.equal(codeOf(() => validateLauncherConfig(nested)),
    "config_placeholder_rejected");
});

test("secrets have no field: only env/dpapi-file references", (t) => {
  const raw = validLauncher(t);
  raw.credentials.agentTokenRef = { kind: "env", name: "lower_case" };
  assert.equal(codeOf(() => validateLauncherConfig(raw)),
    "launcher_config_invalid");
  const dpapi = validLauncher(t);
  dpapi.credentials.nodeTokenRef = {
    kind: "dpapi-file", path: "C:\\state\\node-token.dpapi",
  };
  assert.equal(validateLauncherConfig(dpapi).credentials.nodeTokenRef.kind,
    "dpapi-file");
  const both = validLauncher(t);
  both.credentials.nodeTokenRef = {
    kind: "dpapi-file", path: "/state/node.dpapi", name: "X_TOKEN",
  };
  assert.equal(codeOf(() => validateLauncherConfig(both)),
    "launcher_config_invalid");
});

test("binding_changed with successorApproved is contradictory", (t) => {
  const raw = validLauncher(t);
  raw.binding = { status: "binding_changed", successorApproved: true };
  assert.equal(codeOf(() => validateLauncherConfig(raw)),
    "launcher_config_invalid");
  const fixture = validLauncher(t);
  fixture.binding = {
    status: "binding_changed",
    predecessorRegistrationId: "22222222-2222-4222-8222-222222222222",
  };
  assert.equal(validateLauncherConfig(fixture).binding.status,
    "binding_changed");
});

test("relay config carries launcher; native helper needs the pin", (t) => {
  const { rawConfig } = setupLauncher(t);
  const cfg = validateRelayConfig(structuredClone(rawConfig), ENV);
  assert.equal(cfg.composition.native.kind, "helper");
  assert.equal(cfg.composition.launcher.schemaVersion, 1);
  const noLauncher = structuredClone(rawConfig);
  delete noLauncher.composition.launcher;
  assert.equal(codeOf(() => validateRelayConfig(noLauncher, ENV)),
    "relay_config_composition_invalid");
  const unavailable = structuredClone(rawConfig);
  unavailable.composition.native = { kind: "unavailable" };
  assert.equal(validateRelayConfig(unavailable, ENV)
    .composition.native.kind, "unavailable");
});

test("JSON Schema contract matches validator key sets", () => {
  const schema = JSON.parse(fs.readFileSync(
    new URL("../../config/launcher-config.schema.json", import.meta.url),
    "utf8"));
  assert.deepEqual(Object.keys(schema.properties).sort(),
    [...LAUNCHER_SCHEMA_KEYS.launcher].sort());
  assert.equal(schema.properties.schemaVersion.const, 1);
  assert.equal(schema.additionalProperties, false);
  for (const [name, keys] of Object.entries(LAUNCHER_SCHEMA_KEYS)) {
    if (name === "launcher") continue;
    const node = name === "credentialRef"
      ? schema.$defs.credentialRef
      : name === "expectedProcess"
        ? schema.properties.helper.properties.expectedProcess
        : schema.properties[name];
    assert.deepEqual(Object.keys(node.properties).sort(),
      [...keys].sort(), name);
    assert.equal(node.additionalProperties, false, name);
  }
});

test("helper.codexExecutable is required absolute, no default", (t) => {
  const missing = validLauncher(t);
  delete missing.helper.codexExecutable;
  assert.equal(codeOf(() => validateLauncherConfig(missing)),
    "launcher_config_invalid");
  const bare = validLauncher(t);
  bare.helper.codexExecutable = "codex";
  assert.equal(codeOf(() => validateLauncherConfig(bare)),
    "launcher_config_invalid");
  const win = validLauncher(t);
  win.helper.codexExecutable = "C:\\tools\\codex.exe";
  assert.equal(validateLauncherConfig(win).helper.codexExecutable,
    "C:\\tools\\codex.exe");
});
