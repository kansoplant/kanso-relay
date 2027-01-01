// Approval broker on the single connection (plan v0.5 §2).
// Simulated connection/journal only; never auto-approve.
import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalBroker, APPROVAL_TTL_MS }
  from "../../src/runtime/index.mjs";
import { makeClock } from "./harness.mjs";

function makeBroker(overrides = {}) {
  const clock = makeClock();
  const writes = [];
  const journalEntries = [];
  const connection = {
    respond: (id, result) => writes.push(["respond", id, result]),
    respondError: (id, code, msg) =>
      writes.push(["respondError", id, code, msg]),
  };
  const journal = overrides.journal ??
    { append: (e) => journalEntries.push(e) };
  const broker = new ApprovalBroker({
    connection, launchId: "launch-1", threadId: "thread-1",
    journal, now: clock.now, setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  broker.beginTurn("turn-1");
  return { broker, clock, writes, journalEntries };
}

const approval = (overrides = {}) => ({
  id: 41, method: "item/commandExecution/requestApproval",
  params: { threadId: "thread-1", turnId: "turn-1",
    command: "sim-command" },
  ...overrides,
});

test("whitelisted request held, journaled before surfacing, exact decision writes once", () => {
  const { broker, writes, journalEntries } = makeBroker();
  const held = broker.handleServerRequest(approval());
  assert.equal(held.held, true);
  assert.equal(journalEntries[0].type, "approval_requested");
  assert.equal(journalEntries[0].reference, held.reference);
  assert.equal(journalEntries[0].launchId, "launch-1");
  assert.match(journalEntries[0].paramsDigest, /^[0-9a-f]{64}$/);
  // Status is redacted: no raw params/command.
  const snap = JSON.stringify(broker.pendingSnapshot());
  assert.equal(snap.includes("sim-command"), false);
  // Unauthenticated / unknown / policy-weakening write nothing.
  assert.equal(broker.decide({ reference: held.reference,
    decision: "accept", authenticated: false }).wrote, false);
  assert.equal(broker.decide({ reference: "apr_nope",
    decision: "accept", authenticated: true }).wrote, false);
  assert.equal(broker.decide({ reference: held.reference,
    decision: "acceptForSession", authenticated: true }).wrote, false);
  assert.deepEqual(writes, []);
  const decided = broker.decide({ reference: held.reference,
    decision: "accept", authenticated: true, decidedBy: "owner" });
  assert.equal(decided.ok, true);
  assert.deepEqual(writes, [["respond", 41, { decision: "accept" }]]);
  // Single-use: replay writes nothing.
  assert.equal(broker.decide({ reference: held.reference,
    decision: "accept", authenticated: true }).wrote, false);
  assert.equal(writes.length, 1);
});

test("unknown method and other-thread refused immediately, never held", () => {
  const { broker, writes } = makeBroker();
  const unknown = broker.handleServerRequest(
    approval({ method: "item/unknown/thing" }));
  assert.equal(unknown.refused, true);
  const other = broker.handleServerRequest(approval({
    id: 42, params: { threadId: "thread-2", turnId: "turn-1" } }));
  assert.equal(other.code, "approval_other_thread");
  const wrongTurn = broker.handleServerRequest(approval({
    id: 43, params: { threadId: "thread-1", turnId: "turn-9" } }));
  assert.equal(wrongTurn.refused, true);
  assert.equal(broker.pendingSnapshot().length, 0);
  assert.equal(writes.filter(([k]) => k === "respondError").length, 3);
  assert.equal(writes.some(([k]) => k === "respond"), false);
});

test("legacy aliases and requestUserInput are whitelisted", () => {
  const { broker } = makeBroker();
  const cases = [
    ["execCommandApproval", {}],
    ["applyPatchApproval", {}],
    ["item/fileChange/requestApproval", {}],
    ["item/permissions/requestApproval",
      { permissions: { network: { enabled: true } } }],
    ["item/tool/requestUserInput",
      { questions: [{ id: "q1", question: "Proceed?" }] }],
  ];
  cases.forEach(([method, extra], i) => {
    assert.equal(broker.handleServerRequest(approval({
      id: 100 + i, method,
      params: { threadId: "thread-1", turnId: "turn-1",
        command: "sim-command", ...extra },
    })).held, true, method);
  });
});

test("15min expiry declines on live connection and journals", () => {
  const { broker, clock, writes, journalEntries } = makeBroker();
  const held = broker.handleServerRequest(approval());
  clock.advance(APPROVAL_TTL_MS);
  clock.fireDue();
  assert.deepEqual(writes, [["respond", 41, { decision: "decline" }]]);
  assert.equal(journalEntries.at(-1).type, "approval_expired");
  assert.equal(broker.decide({ reference: held.reference,
    decision: "accept", authenticated: true }).wrote, false);
});

test("connection loss drops pending unanswered, in_doubt, later decision writes nothing", () => {
  const { broker, writes, journalEntries } = makeBroker();
  const held = broker.handleServerRequest(approval());
  const lost = broker.connectionLost();
  assert.deepEqual(lost, { dropped: 1, settlement: "in_doubt" });
  assert.deepEqual(writes, []);
  assert.equal(journalEntries.at(-1).type,
    "approval_dropped_connection_lost");
  assert.equal(broker.decide({ reference: held.reference,
    decision: "accept", authenticated: true }).wrote, false);
  assert.deepEqual(writes, []);
});

test("journal failure declines immediately instead of holding", () => {
  const { broker, writes } = makeBroker({
    journal: { append() { throw new Error("disk"); } },
  });
  const result = broker.handleServerRequest(approval());
  assert.equal(result.held, false);
  assert.deepEqual(writes, [["respond", 41, { decision: "decline" }]]);
  assert.equal(broker.pendingSnapshot().length, 0);
});
