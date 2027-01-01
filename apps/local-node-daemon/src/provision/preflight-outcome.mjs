// Preflight's two distinct outcomes (plan v0.5 §7), as wording
// over the existing launcher preflight — this module reuses
// runPreflight and adds no check of its own.
//
// Read-only dry-run: capability-limited, ordered blockers, exit
// 0/2/3. With the outstanding-check write withheld it correctly
// ends at `outstanding_check_write_not_approved` — that is the
// expected read-only result, not a failure and not PASS. Full
// pre-fence PASS requires the explicitly approved
// outstanding/anchor write; no wording turns the no-write
// packet into PASS, and an evidence record claiming readiness
// without the approved write is inconsistent, never PASS.
import { runPreflight } from "../launcher/preflight.mjs";

export const OUTSTANDING_WRITE_NOT_APPROVED =
  "outstanding_check_write_not_approved";

const WORDING = Object.freeze({
  pass: "PASS: pre-fence ready; the approved outstanding-check " +
    "write was performed and every check passed.",
  read_only_outstanding_check_write_not_approved:
    "Read-only preflight complete: every read-only check passed " +
    "and the outstanding-check write was withheld " +
    "(outstanding_check_write_not_approved). This is the " +
    "expected read-only outcome — not a failure and not PASS. " +
    "Full PASS requires the explicitly approved " +
    "outstanding-check write.",
  blocked: "Blocked: preflight found blockers; see the ordered " +
    "blocker list. This is not PASS.",
});

/**
 * Classify preflight evidence into exactly one outcome:
 * "pass", "read_only_outstanding_check_write_not_approved"
 * (expected read-only ending), or "blocked". `pass` is true
 * only for the first, which requires the approved write to
 * have actually been called.
 */
export function classifyPreflightOutcome({
  evidence, approveOutstandingCheckWrite = false,
} = {}) {
  const blockers = Array.isArray(evidence?.blockers)
    ? evidence.blockers : ["preflight_unavailable"];
  const writeCalled = evidence?.outstanding?.called === true;
  let outcome = "blocked";
  if (blockers.length === 1 &&
      blockers[0] === OUTSTANDING_WRITE_NOT_APPROVED && !writeCalled) {
    outcome = "read_only_outstanding_check_write_not_approved";
  } else if (blockers.length === 0 && evidence?.preFenceReady === true &&
      approveOutstandingCheckWrite && writeCalled) {
    outcome = "pass";
  }
  return Object.freeze({
    outcome,
    pass: outcome === "pass",
    expectedReadOnly:
      outcome === "read_only_outstanding_check_write_not_approved",
    wording: WORDING[outcome],
    blockers: Object.freeze([...blockers]),
  });
}

/**
 * Run the existing launcher preflight and classify its
 * outcome. Exit codes are the launcher's (0 ready / 2 blocker
 * list — including the expected read-only ending / 3 config
 * invalid, handled by the entrypoint before this runs).
 */
export async function runPreflightWithOutcome(args, {
  runPreflightImpl = runPreflight,
} = {}) {
  const { exitCode, evidence } = await runPreflightImpl(args);
  const outcome = classifyPreflightOutcome({
    evidence,
    approveOutstandingCheckWrite:
      args?.approveOutstandingCheckWrite === true,
  });
  return { exitCode, evidence, outcome };
}
