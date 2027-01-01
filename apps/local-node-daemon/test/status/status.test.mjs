// Status (plan v0.5 §7): read-only, scoped, redacted delivery
// state from journal + own-mailbox view. No GET /queue, no
// write composition, no cross-agent stats, no admin decrypt.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  collectStatus, deriveDeliveryCounts, statusServerPort,
} from "../../src/status/status.mjs";

const RECIPIENT = "70b9cac4-88d0-4153-bbda-65fc6032b564";
const REG = "55555555-5555-4555-8555-555555555555";
const OTHER = "04fda0ad-d276-4964-93cf-a476b2f54fff";

const rec = (commandId, transition, detail = {}) =>
  ({ commandId, transition, detail });

function records() {
  return [
    rec(null, "journal_initialized"),
    rec("c-claimed", "intent_prepared"),
    rec("c-submitted", "intent_prepared"),
    rec("c-submitted", "inject_started"),
    rec("c-receipt", "intent_prepared"),
    rec("c-receipt", "inject_started"),
    rec("c-receipt", "outcome_recorded", { outcome: "delivered_evidence" }),
    rec("c-receipt", "canonical_confirmed", { disposition: "delivered" }),
    rec("c-acked", "intent_prepared"),
    rec("c-acked", "settled", { disposition: "delivered" }),
    rec("c-settled", "intent_prepared"),
    rec("c-settled", "settled", { disposition: "delivered" }),
    rec("c-doubt", "intent_prepared"),
    rec("c-doubt", "inject_started"),
    rec("c-doubt", "outcome_recorded", { outcome: "ambiguous" }),
    rec("c-doubt2", "intent_prepared"),
    rec("c-doubt2", "in_doubt"),
  ];
}

test("deriveDeliveryCounts buckets current attempt states", () => {
  const counts = deriveDeliveryCounts(records(), new Set(["c-acked"]));
  assert.deepEqual({ ...counts }, {
    claimed: 1, submitted: 1, receipt: 1, acked: 1,
    settledUnacked: 1, inDoubt: 2, held: 0, open: 5, total: 7,
  });
});

function cfgAndDir(t, over = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), "status-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(join(dir, "state-store.json"), JSON.stringify({
    v: 1, evidence: {}, ackIntent: null,
    ackCompletions: {
      "c-acked": {
        commandId: "c-acked", entryId: "e1", batchId: "b1",
        journalId: "j1",
      },
    },
  }));
  const cfg = {
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example.test",
    recipientAgentId: RECIPIENT, registrationId: REG,
    agentTokenEnv: "KANSO_RELAY_AGENT_TOKEN",
    nodeTokenEnv: "KANSO_RELAY_NODE_TOKEN",
    timeoutMs: 5000,
    composition: {
      journalDir: "journal", continuityAnchorPath: "anchor.json",
      stateStorePath: "state-store.json",
      expectedBinding: { registrationId: REG },
    },
    ...over,
  };
  return { dir, cfg, configPath: join(dir, "config.json") };
}

const journalReader = () => ({
  ok: true, records: records(), tornTailBytes: 0,
  anchor: { journalId: "j1", lastSeq: 17, lastHash: "abc" },
  anchorMatchesTail: true,
});
const mailbox = (over = {}) => ({
  version: 1, counts: { pending: 3, claimed: 1, deadLetter: 0 },
  fence: { state: "sealed", epoch: 4, recipientAgentId: RECIPIENT },
  ...over,
});

test("collectStatus reports queued/claimed/submitted/receipt/acked/in-doubt, redacted", async (t) => {
  const { cfg, configPath } = cfgAndDir(t);
  const calls = [];
  const { exitCode, status } = await collectStatus({
    cfg, configPath, journalReader,
    serverPort: { mailboxFence: async () => { calls.push("fence"); return mailbox(); } },
    env: { KANSO_RELAY_AGENT_TOKEN: "simulated-agent-secret" },
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(calls, ["fence"]);
  assert.equal(status.delivery.queued, 3);
  assert.equal(status.delivery.claimed, 1);
  assert.equal(status.delivery.submitted, 1);
  assert.equal(status.delivery.receipt, 1);
  assert.equal(status.delivery.acked, 1);
  assert.equal(status.delivery.inDoubt, 2);
  assert.equal(status.mailbox.fenceState, "sealed");
  const text = JSON.stringify(status);
  assert.ok(!text.includes("simulated-agent-secret"));
  assert.ok(!text.includes(configPath));
});

test("status server port exposes only the own-mailbox snapshot", () => {
  const port = statusServerPort({
    mailboxFence: () => {}, claimOne: () => {}, ack: () => {},
    outstandingCheck: () => {},
  });
  assert.deepEqual(Object.keys(port), ["mailboxFence"]);
  assert.ok(Object.isFrozen(port));
});

test("cross-agent mailbox snapshot is rejected, never reported", async (t) => {
  const { cfg, configPath } = cfgAndDir(t);
  const { exitCode, status } = await collectStatus({
    cfg, configPath, journalReader,
    serverPort: {
      mailboxFence: async () => mailbox({
        fence: { state: "sealed", epoch: 4, recipientAgentId: OTHER },
      }),
    },
  });
  assert.equal(exitCode, 2);
  assert.equal(status.mailbox, null);
  assert.equal(status.delivery.queued, null);
  assert.ok(status.blockers.includes("mailbox_fence_status_invalid"));
  // Local journal state is still reported.
  assert.equal(status.delivery.inDoubt, 2);
});

test("disabled status makes no network call; unavailable views are null, not zero", async (t) => {
  const { cfg, configPath } = cfgAndDir(t, { enabled: false, mode: "disabled" });
  const { exitCode, status } = await collectStatus({
    cfg, configPath,
    journalReader: () => ({ ok: false, code: "missing_journal_or_anchor" }),
    serverPort: {
      mailboxFence: async () => { throw new Error("must not be called"); },
    },
  });
  assert.equal(exitCode, 2);
  assert.equal(status.mailbox, null);
  assert.equal(status.delivery.queued, null);
  assert.equal(status.delivery.claimed, null);
  assert.ok(status.blockers.includes("missing_journal_or_anchor"));
});

test("server failure degrades status but keeps local journal state", async (t) => {
  const { cfg, configPath } = cfgAndDir(t);
  const { exitCode, status } = await collectStatus({
    cfg, configPath, journalReader,
    serverPort: {
      mailboxFence: async () => {
        const e = new Error("relay_unavailable");
        e.code = "relay_unavailable";
        throw e;
      },
    },
  });
  assert.equal(exitCode, 2);
  assert.ok(status.blockers.includes("relay_unavailable"));
  assert.equal(status.delivery.acked, 1);
});

test("status imports no write/recovery composition and no queue read", () => {
  for (const file of ["status.mjs", "journal-reader.mjs", "index.mjs"]) {
    const source = fs.readFileSync(
      new URL(`../../src/status/${file}`, import.meta.url), "utf8");
    assert.ok(!/from "\.\.\/composition\//.test(source), file);
    assert.ok(!/\.claimOne\(|\.outstandingCheck\(|\.shadowSummary\(|\.ack\(/
      .test(source), file);
  }
});
