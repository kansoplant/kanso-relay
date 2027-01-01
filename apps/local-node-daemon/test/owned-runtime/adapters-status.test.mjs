// Adapters + status guard + run loop (findings 1/10/11):
// bounded grant revocation, authenticated human decision,
// Windows status degraded without inspector and verified with
// the simulated qualified fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import {
  createBoundedGrantRegistrar, createHumanDecisionAdapter,
} from "../../src/owned-runtime/adapters.mjs";
import { collectStatus } from "../../src/status/status.mjs";
import { SIM_POLICY } from "./simulated-child.mjs";
import {
  SIM_OWNER_SID, makeWindowsFixture,
} from "../fixtures/windows-protector.mjs";

const RECIPIENT = "44444444-4444-4444-8444-444444444444";
const NODE = "88888888-8888-4888-8888-888888888888";

function ownedCfg(t, { durability = null } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "owned-status-"));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateRoot = join(dir, "state");
  fs.mkdirSync(stateRoot, { mode: 0o700 });
  const env = {
    KANSO_RELAY_AGENT_TOKEN: "agent", KANSO_RELAY_NODE_TOKEN: "node",
    GRANT_TOKEN: "grant-secret",
  };
  const cfg = validateRelayConfig({
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example", recipientAgentId: RECIPIENT,
    ownedRuntime: {
      version: 1, stateRoot, nodeId: NODE, accountId: "acct",
      homeIdentity: "home-1", accountHomeIdentity: "acct-home",
      homeRef: "home-a", workspaceRef: "ws-a", homeBareName: ".codex-2",
      codexHome: "/local/homes/.codex-2", cwd: "/local/ws",
      executable: "/sim/codex", model: "model-a",
      allowedModels: ["model-a"], policy: SIM_POLICY,
      providerVersionPin: "pin-1",
      registrationGrant: {
        credentialRef: { kind: "env", name: "GRANT_TOKEN" },
        expiresAtMs: Date.now() + 600_000, grantId: "g1",
      },
      ...(durability ? { durability } : {}),
    },
  }, env);
  return { cfg, env, stateRoot, dir };
}

test("registrar revokes bounded grant in finally, even on failure", async (t) => {
  const { cfg, env } = ownedCfg(t);
  const revoked = [];
  const registrar = createBoundedGrantRegistrar({
    cfg, env,
    fetchImpl: async () => ({
      ok: false, status: 409,
      json: async () => ({ error: { code: "registration_conflict" } }),
    }),
    revokeGrant: async (id) => revoked.push(id),
  });
  await assert.rejects(() => registrar({
    launchId: "launch-1", threadId: "thread-1",
    providerThreadRefHash: null, requested: { agentId: RECIPIENT },
  }), /registration_conflict/);
  assert.deepEqual(revoked, ["g1"]);
});

test("human decision requires allowlisted human and exact reference", () => {
  const calls = [];
  const adapter = createHumanDecisionAdapter({
    supervisor: { broker: {
      decide: (args) => { calls.push(args); return { ok: true }; },
    } },
    allowedHumanIds: ["owner-1"],
  });
  assert.equal(adapter.decide({
    reference: "apr_1", decision: "accept", humanId: "stranger",
  }).ok, false);
  assert.equal(adapter.decide({
    reference: "apr_1", decision: "accept-for-session",
    humanId: "owner-1",
  }).ok, false);
  assert.equal(calls.length, 0);
  assert.equal(adapter.decide({
    reference: "apr_1", decision: "decline", humanId: "owner-1",
  }).ok, true);
  assert.equal(calls[0].authenticated, true);
  assert.equal(calls[0].decidedBy, "owner-1");
});

test("status owned windows degraded without inspector, verified with fixture", async (t) => {
  const { cfg, env, stateRoot, dir } = ownedCfg(t, {
    durability: { aclOwnerSid: SIM_OWNER_SID, aclAllowSystem: false },
  });
  const configPath = join(dir, "config.json");
  const journalReader = () => ({ ok: false, code: "missing_journal_or_anchor" });
  const degraded = await collectStatus({
    cfg, configPath, env, platform: "win32", journalReader,
    serverPort: { mailboxFence: async () => ({
      version: 1, counts: { pending: 0, claimed: 0, deadLetter: 0 },
      fence: null,
    }) },
  });
  assert.equal(degraded.exitCode, 2);
  assert.ok(degraded.status.blockers.includes(
    "windows_protected_path_unavailable"));
  assert.equal(degraded.status.owned.guardClaimable, false);

  const fixture = makeWindowsFixture();
  const verified = await collectStatus({
    cfg, configPath, env, platform: "win32", journalReader,
    inspector: fixture.inspector,
    durabilityBinding: fixture.durabilityBinding,
    serverPort: { mailboxFence: async () => ({
      version: 1, counts: { pending: 0, claimed: 0, deadLetter: 0 },
      fence: null,
    }) },
  });
  assert.equal(verified.status.owned.guardClaimable, true);
  assert.ok(!verified.status.blockers.includes(
    "windows_protected_path_unavailable"));
  assert.ok(fs.existsSync(stateRoot));
});
