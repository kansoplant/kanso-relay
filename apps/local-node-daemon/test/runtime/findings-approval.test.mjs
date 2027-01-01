// PR #133 findings 7-9 regression tests: pre-response
// approvals, ended-turn reference invalidation, method-specific
// response encoding. Simulated provider schemas only.
import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalBroker, APPROVAL_TTL_MS }
  from "../../src/runtime/index.mjs";
import { makeClock, makeSupervisor, requested }
  from "./harness.mjs";

function makeBroker(overrides = {}) {
  const clock = makeClock();
  const writes = [];
  const journalEntries = [];
  const connection = {
    respond: (id, result) => writes.push(["respond", id, result]),
    respondError: (id, code, msg) =>
      writes.push(["respondError", id, code, msg]),
  };
  const broker = new ApprovalBroker({
    connection, launchId: "launch-1", threadId: "thread-1",
    journal: overrides.journal ??
      { append: (e) => journalEntries.push(e) },
    now: clock.now, setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    authorizer: overrides.authorizer ?? null,
  });
  return { broker, clock, writes, journalEntries };
}

const req = (id, method, extra = {}, turnId = "turn-1") => ({
  id, method,
  params: { threadId: "thread-1", turnId, ...extra },
});
const CMD = "item/commandExecution/requestApproval";
const FILE = "item/fileChange/requestApproval";
const PERM = "item/permissions/requestApproval";
const INPUT = "item/tool/requestUserInput";
const decide = (broker, reference, extra = {}) =>
  broker.decide({ reference, decision: "accept",
    authenticated: true, ...extra });

test("finding7: approval during turn/start is buffered then held", async () => {
  let emitResult = null;
  const h = makeSupervisor({ connectionOpts: {
    turnStart: async () => {
      emitResult = h.connection.emitServerRequest({
        id: 7, method: FILE,
        params: { threadId: "thread-sim-1", turnId: "turn-sim-1" },
      });
      return { turnId: "turn-sim-1" };
    },
    waitTurn: async () => {
      const pending = h.supervisor.broker.pendingSnapshot();
      assert.equal(pending.length, 1);
      const decided = h.supervisor.broker.decide({
        reference: pending[0].reference, decision: "decline",
        authenticated: true });
      assert.equal(decided.ok, true);
      return { status: "completed" };
    },
  } });
  await h.supervisor.launch(requested());
  const result = await h.supervisor.deliver(
    { text: "x", validUntilMs: h.clock.now() + 60_000 });
  assert.equal(emitResult.buffered, true);
  assert.equal(result.outcome, "submitted");
  assert.deepEqual(h.connection.calls
    .find((c) => Array.isArray(c) && c[0] === "respond"),
    ["respond", 7, { decision: "decline" }]);
  assert.ok(h.journalEntries
    .some((e) => e.type === "approval_requested"));
});

test("finding7: buffered mismatch/abort fail closed; journal on flush", () => {
  const { broker, writes, journalEntries } = makeBroker();
  assert.equal(broker.beginSubmission(), true);
  assert.equal(broker.handleServerRequest(
    req(1, CMD, { command: "sim" }, "turn-9")).buffered, true);
  assert.equal(broker.handleServerRequest(
    req(2, CMD, { command: "sim" })).buffered, true);
  assert.equal(journalEntries.length, 0); // not surfaced yet
  const flushed = broker.beginTurn("turn-1");
  assert.equal(flushed[0].code, "approval_other_turn");
  assert.equal(flushed[1].held, true);
  assert.equal(journalEntries[0].type, "approval_requested");
  assert.ok(writes.some(([k, id]) => k === "respondError" && id === 1));

  const aborted = makeBroker();
  aborted.broker.beginSubmission();
  aborted.broker.handleServerRequest(req(3, CMD, { command: "s" }));
  assert.deepEqual(aborted.broker.abortSubmission(),
    { refused: 1 });
  assert.equal(aborted.broker.pendingSnapshot().length, 0);
  assert.ok(aborted.writes
    .some(([k]) => k === "respondError"));
});

test("finding8: ended turn refs die; successor cannot use them", () => {
  const { broker, writes } = makeBroker();
  broker.beginTurn("turn-1");
  const held = broker.handleServerRequest(
    req(41, CMD, { command: "sim" }));
  assert.equal(held.held, true);
  broker.endTurn("turn-1");
  // Settlement decline written once, reference invalidated.
  assert.deepEqual(writes, [["respond", 41, { decision: "decline" }]]);
  broker.beginTurn("turn-2");
  const delayed = decide(broker, held.reference);
  assert.equal(delayed.ok, false);
  assert.equal(delayed.wrote, false);
  assert.equal(writes.length, 1);
  // Provider request ID reuse on the successor turn refused.
  const reused = broker.handleServerRequest(
    req(41, CMD, { command: "sim" }, "turn-2"));
  assert.equal(reused.code, "approval_request_id_reused");
});

test("finding8: supersede, retirement and binding mismatch", () => {
  const a = makeBroker();
  a.broker.beginTurn("turn-1");
  const heldA = a.broker.handleServerRequest(
    req(1, CMD, { command: "s" }));
  a.broker.beginTurn("turn-2"); // no endTurn: old refs settle
  assert.equal(a.broker.pendingSnapshot().length, 0);
  assert.equal(decide(a.broker, heldA.reference).wrote, false);

  const b = makeBroker();
  b.broker.beginTurn("turn-1");
  const heldB = b.broker.handleServerRequest(
    req(2, CMD, { command: "s" }));
  b.broker.invalidateAll("retired");
  assert.equal(decide(b.broker, heldB.reference).wrote, false);
  assert.deepEqual(b.writes,
    [["respond", 2, { decision: "decline" }]]);

  const c = makeBroker();
  c.broker.beginTurn("turn-1");
  const heldC = c.broker.handleServerRequest(
    req(3, CMD, { command: "s" }));
  const mismatch = decide(c.broker, heldC.reference,
    { turnId: "turn-2" });
  assert.equal(mismatch.code, "decision_binding_mismatch");
  assert.equal(mismatch.wrote, false);
  assert.equal(decide(c.broker, heldC.reference,
    { turnId: "turn-1", requestId: 3 }).ok, true);
});

test("finding8: authorizer surface required when configured", () => {
  const { broker, writes } = makeBroker({
    authorizer: ({ authContext }) =>
      authContext?.proof === "owner-proof",
  });
  broker.beginTurn("turn-1");
  const held = broker.handleServerRequest(
    req(9, CMD, { command: "s" }));
  // Internal authenticated flag alone is not the surface.
  assert.equal(decide(broker, held.reference).code,
    "decision_unauthenticated");
  assert.deepEqual(writes, []);
  assert.equal(decide(broker, held.reference,
    { authContext: { proof: "owner-proof" } }).ok, true);
});

test("finding9: modern and legacy decision encodings", () => {
  const { broker, writes, clock } = makeBroker();
  broker.beginTurn("turn-1");
  const cases = [
    [CMD, "accept", { decision: "accept" }],
    [FILE, "decline", { decision: "decline" }],
    ["execCommandApproval", "accept", { decision: "approved" }],
    ["applyPatchApproval", "decline", { decision: "abort" }],
  ];
  cases.forEach(([method, decision, expected], i) => {
    const held = broker.handleServerRequest(
      req(10 + i, method, { command: "sim" }));
    assert.equal(held.held, true, method);
    assert.equal(broker.decide({ reference: held.reference,
      decision, authenticated: true }).ok, true, method);
    assert.deepEqual(writes.at(-1), ["respond", 10 + i, expected]);
  });
  // Legacy expiry aborts, never generic decline.
  const held = broker.handleServerRequest(
    req(99, "execCommandApproval", { command: "sim" }));
  clock.advance(APPROVAL_TTL_MS);
  clock.fireDue();
  assert.deepEqual(writes.at(-1),
    ["respond", 99, { decision: "abort" }]);
  assert.equal(decide(broker, held.reference).wrote, false);
});

test("finding9: permissions object, turn scope, narrowing only", () => {
  const { broker, writes, clock } = makeBroker();
  broker.beginTurn("turn-1");
  const requestedPerms = { network: { enabled: true },
    fileSystem: { read: ["/sim"] } };
  const held = broker.handleServerRequest(
    req(1, PERM, { permissions: requestedPerms }));
  // Widening beyond the request: refused, reference retained.
  const widened = decide(broker, held.reference,
    { permissions: { network: { enabled: true },
      shell: { enabled: true } } });
  assert.equal(widened.code, "decision_permissions_invalid");
  assert.equal(widened.wrote, false);
  assert.equal(decide(broker, held.reference,
    { permissions: { network: { enabled: true } } }).ok, true);
  assert.deepEqual(writes.at(-1), ["respond", 1,
    { permissions: { network: { enabled: true } },
      scope: "turn" }]);

  const declined = broker.handleServerRequest(
    req(2, PERM, { permissions: requestedPerms }));
  broker.decide({ reference: declined.reference,
    decision: "decline", authenticated: true });
  assert.deepEqual(writes.at(-1), ["respond", 2,
    { permissions: {}, scope: "turn" }]);

  const expired = broker.handleServerRequest(
    req(3, PERM, { permissions: requestedPerms }));
  assert.equal(expired.held, true);
  clock.advance(APPROVAL_TTL_MS);
  clock.fireDue();
  assert.deepEqual(writes.at(-1), ["respond", 3,
    { permissions: {}, scope: "turn" }]);
});

test("finding9: requestUserInput answers schema", () => {
  const { broker, writes, clock } = makeBroker();
  broker.beginTurn("turn-1");
  const questions = [{ id: "q1", question: "Proceed?",
    options: [{ label: "yes" }, { label: "no" }] },
    { id: "q2", question: "Name?" }];
  const held = broker.handleServerRequest(
    req(1, INPUT, { questions }));
  assert.equal(held.held, true);
  // Accept without answers / with invalid option: no write,
  // reference retained for a corrected decision.
  assert.equal(decide(broker, held.reference).code,
    "decision_answers_required");
  assert.equal(decide(broker, held.reference,
    { answers: { q1: "maybe", q2: "sim" } }).code,
    "decision_answers_invalid");
  assert.deepEqual(writes, []);
  assert.equal(decide(broker, held.reference,
    { answers: { q1: "yes", q2: ["sim-name"] } }).ok, true);
  assert.deepEqual(writes.at(-1), ["respond", 1, { answers: {
    q1: { answers: ["yes"] }, q2: { answers: ["sim-name"] } } }]);

  const declined = broker.handleServerRequest(
    req(2, INPUT, { questions }));
  broker.decide({ reference: declined.reference,
    decision: "decline", authenticated: true });
  assert.deepEqual(writes.at(-1), ["respond", 2, { answers: {} }]);

  broker.handleServerRequest(req(3, INPUT, { questions }));
  clock.advance(APPROVAL_TTL_MS);
  clock.fireDue();
  assert.deepEqual(writes.at(-1), ["respond", 3, { answers: {} }]);
});

test("finding9: malformed ids/params refused, journal failure encoded", () => {
  const { broker, writes } = makeBroker();
  broker.beginTurn("turn-1");
  for (const bad of [
    req(null, CMD, { command: "s" }),
    req({ nested: 1 }, CMD, { command: "s" }),
    req(1.5, CMD, { command: "s" }),
    { id: 5, method: CMD, params: "nope" },
    req(6, PERM, {}), // no permissions object
    req(7, INPUT, { questions: [] }),
    req(8, INPUT, { questions: [
      { id: "q", question: "a?" }, { id: "q", question: "b?" }] }),
    req(9, INPUT, { questions: [{ id: "q" }] }),
  ]) {
    assert.equal(broker.handleServerRequest(bad).refused, true,
      JSON.stringify(bad.id));
  }
  assert.equal(broker.pendingSnapshot().length, 0);
  // No response is written to a malformed (unaddressable) id.
  assert.equal(writes.some(([, id]) =>
    id === null || typeof id === "object"), false);

  const failing = makeBroker({
    journal: { append() { throw new Error("disk"); } } });
  failing.broker.beginTurn("turn-1");
  const result = failing.broker.handleServerRequest(
    req(4, PERM, { permissions: { network: { enabled: true } } }));
  assert.equal(result.code, "approval_journal_failed");
  assert.deepEqual(failing.writes, [["respond", 4,
    { permissions: {}, scope: "turn" }]]);
});

test("finding8: nested permission widening rejected, narrowing kept", () => {
  const { broker, writes } = makeBroker();
  broker.beginTurn("turn-1");
  const requestedPerms = {
    network: { enabled: false },
    fileSystem: {
      read: ["/sim/project"],
      entries: [
        { path: { type: "path", path: "/sim/project" },
          access: "read" },
        { path: { type: "path", path: "/sim/project/secret" },
          access: "deny" },
      ],
      globScanMaxDepth: 2,
    },
  };
  const held = broker.handleServerRequest(
    req(50, PERM, { permissions: requestedPerms }));
  assert.equal(held.held, true);
  const denyEntry = requestedPerms.fileSystem.entries[1];
  const widenings = [
    { network: { enabled: true } }, // false -> true
    { fileSystem: { read: ["/"] } }, // parent of requested
    { fileSystem: { write: ["/sim/project"] } }, // read -> write
    { fileSystem: { read: ["/sim/project"],
      entries: [{ path: { type: "path", path: "/sim/project" },
        access: "write" }, denyEntry] } }, // entry access up
    { fileSystem: { read: ["/sim/project"] } }, // deny dropped
    { fileSystem: { read: ["/sim/project"],
      entries: [denyEntry], globScanMaxDepth: 3 } },
    { network: { enabled: false, ports: [443] } }, // unknown nested
    { fileSystem: { read: ["relative/path"],
      entries: [denyEntry] } },
  ];
  for (const permissions of widenings) {
    const result = decide(broker, held.reference, { permissions });
    assert.equal(result.code, "decision_permissions_invalid",
      JSON.stringify(permissions));
    assert.equal(result.wrote, false);
  }
  assert.deepEqual(writes, []);
  // True narrowing: subpath read, deny retained, turn scope.
  const narrowed = {
    network: { enabled: false },
    fileSystem: { read: ["/sim/project/docs"],
      entries: [denyEntry], globScanMaxDepth: 1 },
  };
  assert.equal(decide(broker, held.reference,
    { permissions: narrowed }).ok, true);
  assert.deepEqual(writes.at(-1), ["respond", 50,
    { permissions: narrowed, scope: "turn" }]);

  // A malformed requested profile is refused at hold time.
  const malformed = broker.handleServerRequest(req(51, PERM, {
    permissions: { network: { enabled: "yes" } },
  }));
  assert.equal(malformed.refused, true);
});
