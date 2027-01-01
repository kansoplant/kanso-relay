// Registration loader (launcher plan v3 points 2-3): the server
// record is the source of truth; the local registration JSON is a
// non-secret cache persisted at provisioning time and never edited
// by hand. The loader runs the SAME strict parseRegistration the
// runtime composition runs (schema version, provider/route kinds,
// closed field set, bare refs, pool requirement shape), then
// checks the cache against the operator-pinned expected binding
// at build time; preflight additionally checks it against the
// server record carried by the outstanding-check provenance
// (node/registration/generation/route epoch + home/thread
// hashes — the server stores hashes only). Any mismatch is a
// blocker, never a silent rebind, and a predecessor registration
// is never inherited. Preflight must never certify a registration
// the runtime would reject or bind to another stored thread.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const HEX_DIGEST = /^[0-9a-f]{64}$/;

function fail(code) { const e = new Error(code); e.code = code; throw e; }

const sha256HexOf = (v) =>
  createHash("sha256").update(String(v), "utf8").digest("hex");

/**
 * The registration cache must name exactly the operator-pinned
 * expected binding; any drift refuses before journal open (and
 * therefore before any claim).
 */
export function assertRegistrationMatchesExpected(registration, expected) {
  const checks = [
    [registration?.registrationId, expected.registrationId],
    [registration?.recipientId, expected.recipientId],
    [registration?.registrationGeneration, expected.generation],
    [registration?.homeIdentityLocal, expected.homeIdentity],
    [registration?.providerThreadRef, expected.threadId],
  ];
  if (checks.some(([actual, pinned]) => actual !== pinned)) {
    fail("expected_binding_mismatch");
  }
}

let cachedParser = null;
function strictParser(injected) {
  if (injected) return injected;
  if (!cachedParser) {
    try {
      cachedParser = require(
        "../../../../packages/local-daemon/dist/registration.js",
      ).parseRegistration;
    } catch {
      fail("registration_parser_unavailable");
    }
  }
  return cachedParser;
}

/**
 * Load the local non-secret registration cache, strict-parse it
 * exactly as runtime does, and pin-check it. The file itself must
 * be a plain single-link file (no symlink/junction alias, no
 * hardlink twin, owner-only mode on POSIX); on Windows the
 * preflight journal check additionally guards it through the
 * native handle inspector/ACL policy. `parseRegistration` is an
 * injection seam for tests only.
 */
export function loadRegistrationCache(path, expectedBinding, {
  parseRegistration = null,
} = {}) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    fail("composition_registration_unreadable");
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
      (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
    fail("composition_registration_unprotected");
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    fail("composition_registration_unreadable");
  }
  let registration;
  try {
    registration = strictParser(parseRegistration)(raw);
  } catch (err) {
    if (err?.code === "registration_parser_unavailable") throw err;
    fail("registration_invalid");
  }
  assertRegistrationMatchesExpected(registration, expectedBinding);
  return registration;
}

/**
 * Compare the cache with the server record (outstanding-check
 * provenance + the top-level stored thread hash). Returns
 * {ok:true, routeEpoch, threadHashMode} or a blocker code.
 * Hash fields compare against digests of the cache values, so raw
 * home/thread refs never need to leave the host to be verified.
 * The thread hash must be present in BOTH places and agree: the
 * local digest (hash-bound mode) or an explicit null in both
 * (null-by-design evidence mode, G6). An absent, malformed or
 * disagreeing thread hash is a mismatch, never "no hash stored".
 */
export function compareRegistrationToServerRecord({
  registration, nodeId, provenance, providerThreadRefHash,
}) {
  const p = provenance ?? {};
  const checks = [
    [p.nodeId, nodeId],
    [p.registrationId, registration.registrationId],
    [p.registrationGeneration, registration.registrationGeneration],
    [p.accountHomeIdentityHash, sha256HexOf(registration.accountHomeIdentity)],
  ];
  if (checks.some(([server, local]) => server !== local)) {
    return { ok: false, code: "registration_server_mismatch" };
  }
  if (!Number.isInteger(p.routeEpoch) || p.routeEpoch < 1) {
    return { ok: false, code: "registration_server_mismatch" };
  }
  const localThreadHash = sha256HexOf(registration.providerThreadRef);
  const stored = providerThreadRefHash;
  if (!Object.hasOwn(p, "providerThreadRefHash") ||
      p.providerThreadRefHash !== stored ||
      !(stored === null ||
        (typeof stored === "string" && HEX_DIGEST.test(stored) &&
          stored === localThreadHash))) {
    return { ok: false, code: "registration_server_mismatch" };
  }
  return {
    ok: true,
    routeEpoch: p.routeEpoch,
    threadHashMode: stored === null ? "null_by_design" : "hash_bound",
  };
}

/** Hash-only binding summary for evidence; no raw refs or paths. */
export function registrationEvidenceSummary(registration) {
  return {
    registrationId: registration.registrationId,
    recipientId: registration.recipientId,
    registrationGeneration: registration.registrationGeneration,
    homeIdentityHash: sha256HexOf(registration.homeIdentityLocal),
    providerThreadRefHash: sha256HexOf(registration.providerThreadRef),
  };
}
