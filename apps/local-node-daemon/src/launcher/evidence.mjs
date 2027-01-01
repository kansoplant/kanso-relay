// Preflight evidence (launcher plan v3 point 7): one JSON
// object, hashes/metadata/blocker codes only — no secrets, no
// message content, no filesystem paths, no raw home/thread refs.
// exact_run_ready is always "not_evaluated" in preflight output;
// only a locked exact-run packet (fence epoch + pinned message +
// route CAS evidence) can ever set it, and preflight takes no
// fence to prove readiness.
import { createHash } from "node:crypto";

export const sha256HexOf = (v) =>
  createHash("sha256").update(String(v), "utf8").digest("hex");

/** Canonical JSON (sorted keys) so hashes are stable. */
export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) =>
      `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export const hashOfJson = (value) => sha256HexOf(canonicalJson(value));

/**
 * Assemble the evidence object from allowlisted parts only.
 * `blockers` is the ordered, de-duplicated reason-code list;
 * pre_fence_ready is true exactly when it is empty.
 */
export function buildEvidence({
  timestampMs, configHash, binding, helper, pool, journal, mailbox,
  outstanding, blockers,
}) {
  const codes = [...new Set(blockers)];
  return Object.freeze({
    schemaVersion: 1,
    kind: "local_node_daemon_preflight_evidence",
    timestampMs,
    configHash,
    binding: binding ?? null,
    helper: helper ?? null,
    pool: pool ?? null,
    journal: journal ?? null,
    mailbox: mailbox ?? null,
    outstanding: outstanding ?? null,
    sideEffects: Object.freeze({
      outstandingCheckCalled: outstanding?.called === true,
      localWrites: Object.freeze(["evidence"]),
    }),
    blockers: Object.freeze(codes),
    preFenceReady: codes.length === 0,
    exactRunReady: "not_evaluated",
  });
}

const FORBIDDEN_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/,
  /REPLACE_[A-Z0-9_]+/,
];

const SAFE_CODE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * Normalize an arbitrary thrown value to a bounded reason code.
 * Raw error.code values from fs/native/HTTP layers can carry
 * paths or other unsafe text; only the closed snake_case shape
 * may enter evidence or logs, everything else is the caller's
 * stable fallback. Shape is NOT a secret boundary: a raw code
 * can be shape-valid yet equal a resolved secret, so a code
 * from here is tainted until the containing record passes
 * assertEvidenceRedacted against the full deny-list — and after
 * a redaction failure only hard-coded reasons may be emitted,
 * never the original blocker list.
 */
export function safeBlockerCode(err, fallback) {
  const code = err?.code;
  return typeof code === "string" && SAFE_CODE.test(code)
    ? code : fallback;
}

/**
 * Redaction guard run before evidence is written or logged:
 * the serialized evidence must contain none of the resolved
 * secret values and no bearer/placeholder-shaped string. Throws
 * evidence_redaction_failed; the caller then writes nothing.
 */
export function assertEvidenceRedacted(evidence, secretValues = []) {
  const serialized = JSON.stringify(evidence);
  for (const secret of secretValues) {
    if (typeof secret === "string" && secret.length >= 4 &&
        serialized.includes(secret)) {
      const e = new Error("evidence_redaction_failed");
      e.code = "evidence_redaction_failed";
      throw e;
    }
  }
  if (FORBIDDEN_PATTERNS.some((re) => re.test(serialized))) {
    const e = new Error("evidence_redaction_failed");
    e.code = "evidence_redaction_failed";
    throw e;
  }
  return evidence;
}
