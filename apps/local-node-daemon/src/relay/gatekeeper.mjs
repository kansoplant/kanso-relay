// Durable one-claim gatekeeper (one-message plan v3 §1, P1).
//
// Before any claim request, a reserve record for exactly one run
// ID is created atomically (O_EXCL) and fsynced, bound to the
// recipient, registration, session generation, expected route
// epoch, expected sender/message and deadline. The claim budget
// is cumulative across process/machine restarts because the
// record, not process memory, is the authority:
//
//   not_claimed             reserve exists, no claim request sent
//                           yet; the ONLY state a relaunch under
//                           the same approval may resume from.
//   claim_in_flight         persisted BEFORE the claim request is
//                           sent. A crash/restart that finds this
//                           state cannot prove the request never
//                           reached Relay, so it is outcome-unknown.
//   claim_outcome_unknown   request sent, response lost/timed out
//                           (or found in_flight after restart).
//                           Budget consumed; never claim again.
//   claim_rejected_definite request sent, definite 4xx denial
//                           received. Budget consumed (the request
//                           was sent, so this is not not_claimed).
//   claimed                 a claim response was received; entry
//                           identity is recorded (idle and
//                           pin-mismatch claims land here too).
//                           Budget consumed.
//
// Every transition is tmp-write + fsync + rename + directory
// fsync (POSIX). The tmp file is fsynced through a read/write
// ("r+") handle before the rename: a read-only handle cannot be
// flushed on Windows, and any fsync failure aborts the transition
// before the rename, so no claim may follow an unpersisted state.
// Windows still gets no directory fsync here — native Windows
// durability (flush/ACL/lock) is P6 and is not claimed. The
// record carries a SHA-256 digest over its
// canonical form so corruption/tampering fails closed. Metadata
// only: ids, epoch, timestamps, reason codes — no content, token
// or path is stored or logged. Concurrent processes for one
// registration are fenced by the entrypoint instance lock; this
// store fences every later launch, including after restart.
//
// The budget identity is the run ID alone, never the configured
// statePath filename: the record file is always derived as
// `gatekeeper-<runId>.json` in the statePath's directory, so
// renaming statePath cannot reset a spent budget and reusing one
// statePath for a different run ID cannot couple two budgets.
// Production additionally pins that directory to the declared
// absolute budgetRoot, which must be the continuity anchor's
// directory (see composition/production.mjs) — never the
// --config location — so copying the config elsewhere, or
// editing statePath, cannot move the budget to a fresh location
// or reset a spent one for the same run ID.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export class GatekeeperError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function fail(code) { throw new GatekeeperError(code); }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const STATES = new Set([
  "not_claimed", "claim_in_flight", "claim_outcome_unknown",
  "claim_rejected_definite", "claimed",
]);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort()
        .filter((k) => value[k] !== undefined)
        .map((k) => [k, canonical(value[k])]),
    );
  }
  return value;
}
function digestOf(record) {
  const rest = { ...record };
  delete rest.digest;
  return createHash("sha256")
    .update(JSON.stringify(canonical(rest))).digest("hex");
}
function sealed(record) {
  return { ...record, digest: digestOf(record) };
}

function validateRecord(record) {
  if (!isPlain(record) || record.v !== 1) return false;
  if (!UUID.test(record.runId ?? "")) return false;
  if (!UUID.test(record.recipientAgentId ?? "")) return false;
  if (!UUID.test(record.registrationId ?? "")) return false;
  if (!UUID.test(record.expectedSenderAgentId ?? "")) return false;
  if (!UUID.test(record.expectedMessageId ?? "")) return false;
  if (!Number.isInteger(record.expectedFenceEpoch) ||
      record.expectedFenceEpoch < 1) return false;
  if (typeof record.expectedIdempotencyKey !== "string" ||
      record.expectedIdempotencyKey.length < 1 ||
      record.expectedIdempotencyKey.length > 128) return false;
  if (!Array.isArray(record.ownerAcceptedGaps) ||
      record.ownerAcceptedGaps.some(
        (g) => !["G1", "G2", "G4", "G5", "G6", "G7"].includes(g))) {
    return false;
  }
  if (record.maxClaims !== 1) return false;
  if (!Number.isInteger(record.expectedRouteEpoch) ||
      record.expectedRouteEpoch < 1) return false;
  if (!Number.isInteger(record.sessionGeneration) ||
      record.sessionGeneration < 1) return false;
  if (!Number.isFinite(Date.parse(record.deadlineAt ?? ""))) return false;
  if (!STATES.has(record.state)) return false;
  if (!Number.isInteger(record.launchCount) || record.launchCount < 1) {
    return false;
  }
  if (record.state === "claimed" && !isPlain(record.claim)) return false;
  if (record.state !== "claimed" && record.claim !== null) return false;
  return typeof record.digest === "string" &&
    record.digest === digestOf(record);
}

/**
 * Canonical budget record path for a run ID: the configured
 * statePath contributes only its directory; the filename is
 * derived from the (lowercased) run ID alone.
 */
export function gatekeeperStatePath(statePath, runId) {
  if (typeof statePath !== "string" || statePath === "" ||
      !UUID.test(runId ?? "")) {
    fail("gatekeeper_config_invalid");
  }
  return path.join(
    path.dirname(statePath),
    `gatekeeper-${runId.toLowerCase()}.json`,
  );
}

export class ClaimGatekeeper {
  #statePath;
  #binding;
  #now;
  #record = null;

  /**
   * config: validated gatekeeper config; recipient/registration
   * come from the validated relay config. statePath is resolved
   * by the caller (production: the declared budgetRoot) and
   * contributes only its directory; the record filename is
   * derived from the run ID (gatekeeperStatePath).
   */
  constructor({ config, recipientAgentId, registrationId, statePath, now }) {
    if (!config || !UUID.test(recipientAgentId ?? "") ||
        !UUID.test(registrationId ?? "") ||
        typeof statePath !== "string" || statePath === "") {
      fail("gatekeeper_config_invalid");
    }
    this.#statePath = gatekeeperStatePath(statePath, config.runId);
    this.#now = now ?? (() => Date.now());
    this.#binding = Object.freeze({
      runId: config.runId.toLowerCase(),
      recipientAgentId,
      registrationId,
      sessionGeneration: config.sessionGeneration,
      expectedRouteEpoch: config.expectedRouteEpoch,
      expectedSenderAgentId: config.expectedSenderAgentId,
      expectedMessageId: config.expectedMessageId,
      expectedFenceEpoch: config.expectedFenceEpoch,
      expectedIdempotencyKey: config.expectedIdempotencyKey,
      ownerAcceptedGaps: [...(config.ownerAcceptedGaps ?? [])],
      deadlineAt: config.deadlineAt,
      maxClaims: 1,
    });
  }

  get config() { return this.#binding; }
  /** Resolved canonical record path (derived from the run ID). */
  get statePath() { return this.#statePath; }
  snapshot() { return this.#record ? { ...this.#record } : null; }

  #fsyncDir() {
    if (process.platform === "win32") return;
    const fd = fs.openSync(path.dirname(this.#statePath), "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }

  #persist(next) {
    const record = sealed({ ...next, updatedAtMs: this.#now() });
    const tmp = `${this.#statePath}.tmp-${process.pid}`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      const fd = fs.openSync(tmp, "r+");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, this.#statePath);
      this.#fsyncDir();
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* fail closed below */ }
      fail("gatekeeper_unavailable");
    }
    // Publish in memory only after the durable write succeeded.
    this.#record = record;
    return record;
  }

  #readExisting() {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(this.#statePath, "utf8"));
    } catch {
      fail("gatekeeper_state_corrupt");
    }
    if (!validateRecord(parsed)) fail("gatekeeper_state_corrupt");
    return parsed;
  }

  #assertBinding(record) {
    for (const field of Object.keys(this.#binding)) {
      const expected = this.#binding[field];
      const actual = record[field];
      const same = Array.isArray(expected)
        ? Array.isArray(actual) && actual.length === expected.length &&
          actual.every((v, i) => v === expected[i])
        : actual === expected;
      if (!same) fail("gatekeeper_binding_mismatch");
    }
  }

  /**
   * Atomically reserve the one-claim budget for this run ID, or
   * resume/fence against the durable record of an earlier launch.
   * Must complete before any claim request. Throws a
   * GatekeeperError whose code is the hold reason.
   */
  reserve() {
    if (this.#now() > Date.parse(this.#binding.deadlineAt)) {
      fail("gatekeeper_deadline_exceeded");
    }
    try {
      fs.mkdirSync(path.dirname(this.#statePath), { recursive: true });
    } catch { fail("gatekeeper_unavailable"); }
    const fresh = sealed({
      v: 1, ...this.#binding, state: "not_claimed",
      launchCount: 1, lastHoldCode: null, claim: null,
      reservedAtMs: this.#now(), updatedAtMs: this.#now(),
    });
    let fd;
    try {
      fd = fs.openSync(this.#statePath, "wx", 0o600);
    } catch (e) {
      if (e?.code !== "EEXIST") fail("gatekeeper_unavailable");
    }
    if (fd !== undefined) {
      try {
        fs.writeSync(fd, `${JSON.stringify(fresh)}\n`);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        this.#fsyncDir();
      } catch {
        try { fs.closeSync(fd); } catch { /* already closed */ }
        // A partial reserve still fences the run ID: the file
        // exists, so the next launch reads it and fails closed
        // (corrupt) instead of claiming on a guessed budget.
        fail("gatekeeper_unavailable");
      }
      this.#record = fresh;
      return { resumed: false, record: { ...fresh } };
    }
    const existing = this.#readExisting();
    this.#assertBinding(existing);
    if (existing.state === "claim_in_flight" ||
        existing.state === "claim_outcome_unknown") {
      fail("gatekeeper_claim_outcome_unknown");
    }
    if (existing.state !== "not_claimed") {
      fail("gatekeeper_budget_consumed");
    }
    // Proven not_claimed: the same approval may relaunch. Count
    // the launch durably so the evidence shows every attempt to
    // enter the window, then let ingress checks run again.
    const resumed = this.#persist({
      ...existing, launchCount: existing.launchCount + 1,
    });
    return { resumed: true, record: { ...resumed } };
  }

  /** Pre-claim hold (ingress/defer): budget stays not_claimed. */
  recordPreClaimHold(code) {
    if (this.#record?.state !== "not_claimed") return;
    this.#persist({ ...this.#record, lastHoldCode: code });
  }

  /**
   * Persist claim_in_flight BEFORE the claim request is sent.
   * This ordering is what makes a crash during the request
   * outcome-unknown instead of a free second claim.
   */
  beginClaim() {
    if (this.#record?.state !== "not_claimed") {
      fail("gatekeeper_budget_consumed");
    }
    if (this.#now() > Date.parse(this.#binding.deadlineAt)) {
      fail("gatekeeper_deadline_exceeded");
    }
    this.#persist({ ...this.#record, state: "claim_in_flight" });
  }

  #finishClaim(state, claim, code) {
    if (this.#record?.state !== "claim_in_flight") {
      fail("gatekeeper_state_corrupt");
    }
    this.#persist({
      ...this.#record, state, claim, lastHoldCode: code ?? null,
    });
  }

  recordClaimOutcomeUnknown(code) {
    this.#finishClaim("claim_outcome_unknown", null, code);
  }

  recordClaimRejectedDefinite(code) {
    this.#finishClaim("claim_rejected_definite", null, code);
  }

  /**
   * Record the received claim (entry identity, or idle) before
   * the handler runs: from here the budget is consumed whatever
   * the handler, pin check or ACK does next.
   */
  recordClaimed(claim, code = null) {
    this.#finishClaim("claimed", claim, code);
  }
}

/**
 * Ingress-exclusivity check over the passive shadow summary for
 * exactly the expected sender (plan v3 §1.3): the window may
 * claim only when the one expected message is the sole pending
 * entry from that sender, nothing from that sender is already
 * claimed (legacy reader quiescent) and nothing is dead-lettered.
 * Foreign-sender totals are not visible in this scoped summary,
 * so this is NOT a pre-claim proof of mailbox exclusivity: P2
 * stays BLOCKED for exact-run until an own-recipient totals read
 * or a server producer gate is separately approved and built
 * (procedure §8). This slice does not widen the client allowlist
 * or any permission to close that gap; the post-claim
 * sender/message pin is containment, not proof.
 */
export function evaluateIngress(summary, config, nowMs) {
  const bad = (code) => ({ ok: false, code });
  if (!isPlain(summary) || summary.version !== 1 ||
      !Number.isFinite(Date.parse(summary.snapshotAt ?? "")) ||
      !isPlain(summary.counts)) {
    return bad("gatekeeper_ingress_summary_invalid");
  }
  if (!Array.isArray(summary.senderAgentIds) ||
      summary.senderAgentIds.length !== 1 ||
      summary.senderAgentIds[0] !== config.expectedSenderAgentId) {
    return bad("gatekeeper_ingress_summary_invalid");
  }
  const ageMs = nowMs - Date.parse(summary.snapshotAt);
  const maxAge = config.ingressMaxSnapshotAgeMs ?? 30000;
  if (ageMs < -maxAge || ageMs > maxAge) {
    return bad("gatekeeper_ingress_summary_stale");
  }
  const { pending, claimed, deadLetter } = summary.counts;
  if (![pending, claimed, deadLetter].every(
    (n) => Number.isInteger(n) && n >= 0)) {
    return bad("gatekeeper_ingress_summary_invalid");
  }
  if (pending !== 1 || claimed !== 0 || deadLetter !== 0) {
    return bad("gatekeeper_ingress_not_exclusive");
  }
  return { ok: true };
}
