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
      version: 2, stateRoot, nodeId: NODE, accountId: "acct",
      accountGroups: [{ groupId: "group-a", binding: RECIPIENT,
        stateRoot: join(dir, "group-a"), enabled: true,
        accounts: [{ accountId: "acct", label: "acct",
          home: join(dir, "group-a", "accounts", "acct"),
          enabled: true }] }],
      homeIdentity: "home-1", accountHomeIdentity: "acct-home",
      homeRef: "home-a", workspaceRef: "ws-a", homeBareName: ".codex-2",
      codexHome: join(dir, "group-a", "accounts", "acct"),
      cwd: "/local/ws",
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
    providerThreadRefHash: null,
    requested: { agentId: RECIPIENT,
      accountHomeIdentity: "acct-home-selected" },
  }), /registration_conflict/);
  assert.deepEqual(revoked, ["g1"]);
});

test("finding9: allowlist name alone never authenticates", async () => {
  const calls = [];
  const adapter = createHumanDecisionAdapter({
    supervisor: { broker: {
      decide: (args) => { calls.push(args); return { ok: true }; },
    } },
    allowedHumanIds: ["owner-1"],
  });
  // Production default: explicitly unavailable, filling in the
  // allowlisted name enables nothing and writes nothing.
  assert.equal(adapter.available, false);
  assert.equal(adapter.code, "human_decision_unavailable");
  assert.deepEqual(await adapter.decide({
    reference: "apr_1", decision: "accept", humanId: "owner-1",
  }), { ok: false, code: "human_decision_unavailable",
    wrote: false });
  assert.equal(calls.length, 0);
});

test("finding9: boundary authenticator binds identity + reference", async () => {
  const calls = [];
  const seen = [];
  const adapter = createHumanDecisionAdapter({
    supervisor: { broker: {
      decide: (args) => { calls.push(args); return { ok: true }; },
    } },
    allowedHumanIds: ["owner-1"],
    authenticateDecision: async (input) => {
      seen.push(input);
      if (input.credential !== "boundary-session") {
        return { authenticated: false };
      }
      return { authenticated: true, authorized: true,
        humanId: "owner-1", reference: input.reference };
    },
  });
  assert.equal(adapter.available, true);
  // No credential: broker never called.
  assert.equal((await adapter.decide({
    reference: "apr_1", decision: "accept", humanId: "owner-1",
  })).code, "decision_human_unauthenticated");
  // Self-declared identity disagreeing with authenticated one.
  assert.equal((await adapter.decide({
    reference: "apr_1", decision: "accept", humanId: "stranger",
    credential: "boundary-session",
  })).code, "decision_human_unauthenticated");
  assert.equal(calls.length, 0);
  // Exact live reference + answers/permissions/binding forwarded.
  const answers = { q1: ["yes"] };
  const permissions = { network: { enabled: false } };
  assert.equal((await adapter.decide({
    reference: "apr_1", decision: "accept", answers, permissions,
    launchId: "launch-1", threadId: "thread-1", turnId: "turn-1",
    requestId: 7, method: "item/permissions/requestApproval",
    credential: "boundary-session",
  })).ok, true);
  assert.equal(seen.at(-1).binding.turnId, "turn-1");
  assert.deepEqual(calls[0], {
    reference: "apr_1", decision: "accept", answers, permissions,
    launchId: "launch-1", threadId: "thread-1", turnId: "turn-1",
    requestId: 7, method: "item/permissions/requestApproval",
    authenticated: true, decidedBy: "owner-1",
    authContext: { humanId: "owner-1", reference: "apr_1" },
  });

  // Authenticator naming a different reference is refused.
  const wrongRef = createHumanDecisionAdapter({
    supervisor: { broker: { decide: () => ({ ok: true }) } },
    allowedHumanIds: ["owner-1"],
    authenticateDecision: () => ({ authenticated: true,
      authorized: true, humanId: "owner-1", reference: "apr_2" }),
  });
  assert.equal((await wrongRef.decide({
    reference: "apr_1", decision: "accept",
    credential: "boundary-session",
  })).code, "decision_human_unauthenticated");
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
