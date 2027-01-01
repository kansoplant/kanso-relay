// Preflight two outcomes (plan v0.5 §7): read-only ends at
// outstanding_check_write_not_approved — expected, not a
// failure, not PASS; full PASS only with the approved write.
// Reuses the launcher preflight; classification is pure.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifyPreflightOutcome, runPreflightWithOutcome,
} from "../../src/provision/preflight-outcome.mjs";

const evidence = (blockers, called) => ({
  blockers, preFenceReady: blockers.length === 0,
  outstanding: { called },
});

test("read-only ending is the expected outcome, never PASS", () => {
  const outcome = classifyPreflightOutcome({
    evidence: evidence(["outstanding_check_write_not_approved"], false),
    approveOutstandingCheckWrite: false,
  });
  assert.equal(outcome.outcome,
    "read_only_outstanding_check_write_not_approved");
  assert.equal(outcome.pass, false);
  assert.equal(outcome.expectedReadOnly, true);
  assert.match(outcome.wording, /not a failure and not PASS/);
});

test("full PASS requires the approved write to have been called", () => {
  const pass = classifyPreflightOutcome({
    evidence: evidence([], true), approveOutstandingCheckWrite: true,
  });
  assert.equal(pass.outcome, "pass");
  assert.equal(pass.pass, true);
  // No wording turns the no-write packet into PASS: readiness
  // claimed without approval/write is inconsistent, blocked.
  for (const args of [
    { evidence: evidence([], false), approveOutstandingCheckWrite: false },
    { evidence: evidence([], false), approveOutstandingCheckWrite: true },
    { evidence: evidence([], true), approveOutstandingCheckWrite: false },
  ]) {
    const outcome = classifyPreflightOutcome(args);
    assert.equal(outcome.pass, false);
    assert.equal(outcome.outcome, "blocked");
  }
});

test("other blockers are blocked, including read-only plus more", () => {
  for (const blockers of [
    ["mailbox_fence_present"],
    ["outstanding_check_write_not_approved", "pool_unavailable"],
  ]) {
    const outcome = classifyPreflightOutcome({
      evidence: evidence(blockers, false),
      approveOutstandingCheckWrite: false,
    });
    assert.equal(outcome.outcome, "blocked");
    assert.equal(outcome.expectedReadOnly, false);
  }
});

test("runPreflightWithOutcome reuses the launcher preflight result", async () => {
  const seen = [];
  const { exitCode, outcome } = await runPreflightWithOutcome(
    { cfg: {}, configPath: "x", approveOutstandingCheckWrite: false },
    {
      runPreflightImpl: async (args) => {
        seen.push(args);
        return {
          exitCode: 2,
          evidence: evidence(
            ["outstanding_check_write_not_approved"], false),
        };
      },
    });
  assert.equal(seen.length, 1);
  assert.equal(exitCode, 2);
  assert.equal(outcome.expectedReadOnly, true);
});
