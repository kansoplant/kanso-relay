// CLI integration for provision/status (plan v0.5 §7) through
// the real entrypoint, with existing commands unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, parseArgs } from "../../src/entrypoint.mjs";
import {
  SIM_OWNER_SID, makeWindowsFixture, provisionDepsForHost,
} from "../fixtures/windows-protector.mjs";

const RECIPIENT = "70b9cac4-88d0-4153-bbda-65fc6032b564";
const REG = "55555555-5555-4555-8555-555555555555";
const sha = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;

function tempDir(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "daemon-cli-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("parseArgs: provision takes --setup only, others keep --config", () => {
  assert.equal(parseArgs(["provision", "--setup", "s.json"]).setupPath, "s.json");
  assert.equal(parseArgs(["status", "--config", "c.json"]).command, "status");
  assert.equal(parseArgs(["preflight", "--config", "c.json",
    "--approve-outstanding-check-write"]).approveOutstandingCheckWrite, true);
  assert.throws(() => parseArgs(["provision", "--config", "c.json"]),
    /daemon_args_invalid/);
  assert.throws(() => parseArgs(["status", "--setup", "s.json"]),
    /daemon_args_invalid/);
  assert.throws(() => parseArgs(["provision"]), /daemon_setup_path_missing/);
  assert.throws(() => parseArgs(["bogus", "--config", "c.json"]),
    /daemon_command_invalid/);
});

test("provision CLI: complete 0, incomplete 2, invalid spec 3", async (t) => {
  const dir = tempDir(t);
  const helperPath = join(dir, "helper.bin");
  fs.writeFileSync(helperPath, "helper-bytes");
  const spec = {
    schemaVersion: 1, kind: "local_node_daemon_setup_spec",
    stateRoot: join(dir, "state"), recipientAgentId: RECIPIENT,
    helper: { path: helperPath, sha256: sha("helper-bytes") },
    credentials: {
      agentTokenRef: { kind: "env", name: "KANSO_AGENT_TOKEN" },
      nodeTokenRef: { kind: "env", name: "KANSO_NODE_TOKEN" },
    },
  };
  const setupPath = join(dir, "setup.json");
  fs.writeFileSync(setupPath, JSON.stringify(spec));
  const outputs = [];
  const lines = [];
  const deps = {
    env: {}, log: (f) => lines.push(f),
    writeOutput: (v) => outputs.push(v),
    fetchImpl: async () => { throw new Error("network must not be called"); },
    provisionDeps: provisionDepsForHost(spec),
  };
  fs.writeFileSync(setupPath, JSON.stringify(spec));
  assert.equal(await main(["provision", "--setup", setupPath], deps), 0);
  assert.equal(outputs.at(-1).complete, true);
  assert.equal(outputs.at(-1).manifest.runtime, false);
  assert.equal(lines.at(-1).state, "setup_complete");

  fs.writeFileSync(helperPath, "tampered");
  assert.equal(await main(["provision", "--setup", setupPath], deps), 2);
  assert.deepEqual(outputs.at(-1).blockers, ["helper_hash_mismatch"]);
  assert.equal(lines.at(-1).state, "setup_incomplete");

  fs.writeFileSync(setupPath, JSON.stringify({ ...spec, schemaVersion: 9 }));
  assert.equal(await main(["provision", "--setup", setupPath], deps), 3);
  assert.equal(await main(["provision", "--setup", join(dir, "nope.json")], deps), 3);
});

test("provision CLI windows: simulated fixture completes, default refuses", async (t) => {
  const dir = tempDir(t);
  const helperPath = join(dir, "helper.bin");
  fs.writeFileSync(helperPath, "helper-bytes");
  const spec = {
    schemaVersion: 1, kind: "local_node_daemon_setup_spec",
    stateRoot: join(dir, "state"), recipientAgentId: RECIPIENT,
    helper: { path: helperPath, sha256: sha("helper-bytes") },
    credentials: {
      agentTokenRef: { kind: "env", name: "KANSO_AGENT_TOKEN" },
      nodeTokenRef: { kind: "env", name: "KANSO_NODE_TOKEN" },
    },
    aclOwnerSid: SIM_OWNER_SID,
  };
  const setupPath = join(dir, "setup.json");
  fs.writeFileSync(setupPath, JSON.stringify(spec));
  const outputs = [];
  const base = {
    env: {}, log: () => {}, writeOutput: (v) => outputs.push(v),
  };
  // Default Windows path, no native protector: incomplete (2).
  assert.equal(await main(["provision", "--setup", setupPath], {
    ...base, provisionDeps: { platform: "win32" },
  }), 2);
  // Finding 6: without the qualified creation boundary it
  // fails closed before creating the state root at all.
  assert.ok(outputs.at(-1).blockers.includes(
    "windows_protected_path_unavailable"));
  assert.equal(fs.existsSync(spec.stateRoot), false);
  // Simulated qualified protector/inspector/durability: complete.
  const fixture = makeWindowsFixture();
  assert.equal(await main(["provision", "--setup", setupPath], {
    ...base,
    provisionDeps: {
      platform: "win32", protectPath: fixture.protectPath,
      inspector: fixture.inspector,
      durabilityBinding: fixture.durabilityBinding,
    },
  }), 0);
  assert.equal(outputs.at(-1).complete, true);
});

test("status CLI: reported 0, degraded 2, config invalid 3, no queue read", async (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example.test",
    recipientAgentId: RECIPIENT, registrationId: REG,
  }));
  const outputs = [];
  const lines = [];
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    return {
      ok: true, status: 200,
      json: async () => ({
        version: 1, counts: { pending: 2, claimed: 0, deadLetter: 0 },
        fence: null,
      }),
    };
  };
  const deps = {
    env: {
      KANSO_RELAY_AGENT_TOKEN: "simulated-agent-secret",
      KANSO_RELAY_NODE_TOKEN: "simulated-node-secret",
    },
    log: (f) => lines.push(f),
    writeOutput: (v) => outputs.push(v),
    fetchImpl,
    statusDeps: {
      journalReader: () => ({
        ok: true, records: [], tornTailBytes: 0,
        anchor: { journalId: "j1", lastSeq: 1, lastHash: "abc" },
        anchorMatchesTail: true,
      }),
    },
  };
  // No composition in config: local view degraded, mailbox read.
  assert.equal(await main(["status", "--config", configPath], deps), 2);
  assert.equal(outputs.at(-1).kind, "local_node_daemon_status");
  assert.equal(outputs.at(-1).delivery.queued, 2);
  assert.ok(outputs.at(-1).blockers.includes("status_composition_missing"));
  assert.deepEqual(urls, ["https://relay.example.test/queue/mailbox-fence"]);
  assert.ok(!JSON.stringify(outputs.at(-1)).includes("simulated-"));

  fs.writeFileSync(configPath, JSON.stringify({ version: 2 }));
  assert.equal(await main(["status", "--config", configPath], deps), 3);
});

test("existing commands still work: check-config and disabled run", async (t) => {
  const dir = tempDir(t);
  const configPath = join(dir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify({
    version: 1, mode: "disabled",
    baseUrl: "https://relay.example.test",
    recipientAgentId: RECIPIENT, registrationId: REG,
  }));
  const lines = [];
  const deps = {
    env: {}, log: (f) => lines.push(f),
    fetchImpl: async () => { throw new Error("network must not be called"); },
  };
  assert.equal(await main(["check-config", "--config", configPath], deps), 0);
  assert.equal(await main(["run", "--config", configPath], deps), 0);
  assert.equal(lines.at(-1).state, "disabled");
});
