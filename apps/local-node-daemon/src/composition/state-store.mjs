// Durable composition state (contract §7.2): retained canonical
// evidence payloads (minted once, replayed byte-identical), the
// pending-ACK intent and proven ACK-completion markers. One
// versioned JSON file beside the journal, published by tmp-write +
// fsync + rename + directory fsync (POSIX only; the tmp file is
// fsynced through a read/write handle because Windows cannot flush
// a read-only one, and Windows directory durability is not claimed
// here). Metadata/evidence only: no
// message content, tokens or paths. A corrupt store fails closed;
// it never guesses a payload.
//
// AC-01: a settled/delivered journal attempt is pending ACK until a
// completion marker bound to the exact journalId + commandId +
// entryId + batchId is durable here. The marker is written in the
// same atomic persist that clears the intent, only after the server
// ACK is proven (exact ACK response or lookup queueState=acked).
// No marker (crash before intent-write, intent-write failure, lost
// state file, marker from another journal) means not done: recovery
// reconstructs the intent from the journal and reconciles first.
import fs from "node:fs";
import path from "node:path";
import { evidencePayloadHashFor } from "./s1-mapping.mjs";

export class CompositionStateError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v !== "";

function validateAckRecord(record, { requireJournalId }) {
  if (!isPlain(record)) return false;
  for (const field of ["commandId", "entryId", "batchId"]) {
    if (!isNonEmptyString(record[field])) return false;
  }
  if (requireJournalId && !isNonEmptyString(record.journalId)) return false;
  if (record.journalId !== undefined && record.journalId !== null &&
      !isNonEmptyString(record.journalId)) return false;
  return true;
}

function validateState(state) {
  if (!isPlain(state) || state.v !== 1) return false;
  if (!isPlain(state.evidence)) return false;
  for (const [id, record] of Object.entries(state.evidence)) {
    if (!isPlain(record) || !isPlain(record.evidence)) return false;
    if (record.evidence.evidenceId !== id) return false;
    if (typeof record.hash !== "string") return false;
    if (evidencePayloadHashFor(record.evidence) !== record.hash) return false;
  }
  if (state.ackIntent !== null &&
      !validateAckRecord(state.ackIntent, { requireJournalId: false })) {
    return false;
  }
  // Absent in pre-AC-01 stores: no proven completions, so every
  // settled/delivered attempt reconciles again before any claim.
  if (state.continuityLostFor !== undefined) {
    if (!Array.isArray(state.continuityLostFor) ||
        state.continuityLostFor.some((id) => !isNonEmptyString(id))) {
      return false;
    }
  }
  if (state.ackCompletions !== undefined) {
    if (!isPlain(state.ackCompletions)) return false;
    for (const [id, record] of Object.entries(state.ackCompletions)) {
      if (!validateAckRecord(record, { requireJournalId: true })) return false;
      if (record.commandId !== id) return false;
    }
  }
  return true;
}

/** Exact ACK binding match; a legacy intent may lack journalId. */
function ackBindingMatches(record, expected, { journalIdRequired }) {
  if (!record || !expected) return false;
  if (record.commandId !== expected.commandId ||
      record.entryId !== expected.entryId ||
      record.batchId !== expected.batchId) return false;
  if (journalIdRequired || record.journalId != null) {
    return isNonEmptyString(expected.journalId) &&
      record.journalId === expected.journalId;
  }
  return true;
}

export class CompositionStateStore {
  #path;
  #state;
  #existed;

  constructor(statePath) {
    if (typeof statePath !== "string" || statePath === "") {
      throw new CompositionStateError("composition_state_path_missing");
    }
    this.#path = statePath;
    if (fs.existsSync(statePath)) {
      this.#existed = true;
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
      } catch {
        throw new CompositionStateError("composition_state_corrupt");
      }
      if (!validateState(parsed)) {
        throw new CompositionStateError("composition_state_corrupt");
      }
      this.#state = { ackCompletions: {}, continuityLostFor: [], ...parsed };
    } else {
      this.#existed = false;
      this.#state = {
        v: 1, evidence: {}, ackIntent: null, ackCompletions: {},
        continuityLostFor: [],
      };
    }
  }

  /** True when the file already existed at open (continuity signal). */
  get existed() {
    return this.#existed;
  }

  #persist(next) {
    const tmp = `${this.#path}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    // "r+", not "r": Windows FlushFileBuffers (fsync) requires a
    // handle opened with write access, so fsyncing a read-only
    // handle fails there and every persist would abort. Same
    // pattern as the gatekeeper persist.
    const fd = fs.openSync(tmp, "r+");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.#path);
    if (process.platform !== "win32") {
      const dirFd = fs.openSync(path.dirname(this.#path), "r");
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    }
    // Publish in memory only after the durable write succeeded: a
    // cache hit must be proof of durability (I-03-R1).
    this.#state = next;
    this.#existed = true;
  }

  /**
   * Retain one evidence payload before its first POST. Returns the
   * retained record; a different payload under the same evidenceId is
   * a conflict and never overwrites the original.
   */
  retainEvidence(evidence) {
    const hash = evidencePayloadHashFor(evidence);
    const existing = this.#state.evidence[evidence.evidenceId];
    if (existing) {
      return existing.hash === hash
        ? { ok: true, record: existing, replay: true }
        : { ok: false, code: "evidence_conflict", record: existing };
    }
    const record = { evidence, hash };
    const next = {
      ...this.#state,
      evidence: { ...this.#state.evidence, [evidence.evidenceId]: record },
    };
    this.#persist(next);
    return { ok: true, record, replay: false };
  }

  evidenceFor(evidenceId) {
    return this.#state.evidence[evidenceId] ?? null;
  }

  /** Record ack intent durably BEFORE the ACK is attempted (§4.10). */
  setAckIntent(intent) {
    if (!validateAckRecord(intent, { requireJournalId: false })) {
      throw new CompositionStateError("ack_intent_invalid");
    }
    const current = this.#state.ackIntent;
    if (current) {
      const sameBinding = current.commandId === intent.commandId &&
        current.entryId === intent.entryId &&
        current.batchId === intent.batchId &&
        (current.journalId == null || intent.journalId == null ||
          current.journalId === intent.journalId);
      if (sameBinding) return current;
      throw new CompositionStateError("ack_intent_conflict");
    }
    const record = {
      commandId: intent.commandId,
      entryId: intent.entryId,
      batchId: intent.batchId,
      journalId: intent.journalId ?? null,
      recordedAtMs: intent.recordedAtMs ?? null,
    };
    this.#persist({ ...this.#state, ackIntent: record });
    return record;
  }

  ackIntent() {
    return this.#state.ackIntent;
  }

  /** True when the stored intent is exactly this ACK binding. */
  ackIntentMatches(expected) {
    return ackBindingMatches(
      this.#state.ackIntent, expected, { journalIdRequired: false });
  }

  ackCompletionFor(commandId) {
    return this.#state.ackCompletions[commandId] ?? null;
  }

  /**
   * Proven ACK completion for exactly this journal + binding. A
   * marker for another journal/entry/batch is not proof (AC-01).
   */
  hasAckCompletion(expected) {
    return ackBindingMatches(
      this.ackCompletionFor(expected?.commandId), expected,
      { journalIdRequired: true });
  }

  /**
   * Atomically record proven ACK completion and clear the matching
   * intent in one durable persist. A crash/failure before this
   * returns leaves the intent (or its journal reconstruction)
   * pending, so recovery reconciles again; it is never "done".
   * An intent for a different command is left untouched.
   */
  completeAck(expected) {
    if (!validateAckRecord(expected, { requireJournalId: true })) {
      throw new CompositionStateError("ack_completion_invalid");
    }
    const record = {
      commandId: expected.commandId,
      entryId: expected.entryId,
      batchId: expected.batchId,
      journalId: expected.journalId,
      completedAtMs: expected.completedAtMs ?? null,
    };
    const intent = this.#state.ackIntent;
    const clearIntent = intent?.commandId === record.commandId;
    if (this.hasAckCompletion(record) && !clearIntent) {
      return this.ackCompletionFor(record.commandId);
    }
    this.#persist({
      ...this.#state,
      ackIntent: clearIntent ? null : intent,
      ackCompletions: {
        ...this.#state.ackCompletions, [record.commandId]: record,
      },
    });
    return record;
  }

  /**
   * Durably record that this store was missing while the journal
   * already held these attempts: their retained evidence payloads
   * are lost, so reconstructing an ACK intent into a fresh store
   * must not mask the STATE_MISSING guard for them (AC-01).
   * Scoped to those commandIds; future attempts are unaffected.
   */
  markContinuityLost(commandIds) {
    const merged = [...new Set([
      ...this.#state.continuityLostFor, ...commandIds,
    ])];
    if (merged.length === this.#state.continuityLostFor.length) return;
    this.#persist({ ...this.#state, continuityLostFor: merged });
  }

  continuityLostFor(commandId) {
    return this.#state.continuityLostFor.includes(commandId);
  }

  clearAckIntent(commandId) {
    const current = this.#state.ackIntent;
    if (!current) return;
    if (commandId && current.commandId !== commandId) return;
    this.#persist({ ...this.#state, ackIntent: null });
  }
}
