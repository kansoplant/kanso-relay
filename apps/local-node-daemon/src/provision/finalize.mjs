// Binding finalization helpers (plan v0.5 §7): the steps that
// run inside first `run`, after the acknowledged thread and the
// reconciled registration receipt — once-only journal/anchor
// initialization in a fresh journal namespace for that
// registration, registration cache + final config commit via
// the manifest commit pointer (§4), preflight, then claimable.
// Provision (provision.mjs) deliberately does none of this.
//
// Interface note: these helpers implement against a small
// local interface; the runtime/registry module (src/runtime,
// supervisor workstream) supplies the real ports and wires
// finalizeBinding into first `run`:
//   journalInitializer.initialize({journalDir, anchorPath,
//     registrationId}) -> {journalId}
//     Real journal genesis binding the registrationId. Called
//     at most once per registration namespace, ever.
//   runPreflight() -> {exitCode, evidence}
//     The launcher preflight over the final config.
//   receipt: {registrationId, registrationGeneration,
//     sessionGeneration} — server-minted generations, stored
//     verbatim, never invented locally.
// Registry-record persistence itself stays with the runtime
// module; this file owns namespace layout, once-only
// initialization, the manifest-pointer commit and the
// finalization order.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import {
  assertEvidenceRedacted, canonicalJson,
} from "../launcher/evidence.mjs";
import { classifyPreflightOutcome } from "./preflight-outcome.mjs";
import { createPathGuard } from "../owned-runtime/path-guard.mjs";

export const CONFIG_MANIFEST_KIND = "local_node_daemon_config_manifest";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MARKER_NAME = "journal-namespace.json";

function fail(code) { const e = new Error(code); e.code = code; throw e; }
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sha256Of = (text) =>
  `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

// Protected publication (finding 10): every marker/revision/
// manifest write goes through the path guard — POSIX atomic
// write+fsync file+directory with owner-only modes, Windows
// only through the qualified native durability binding. No
// silent best-effort directory fsync remains.
function resolveGuard(guard, platform) {
  return guard ?? createPathGuard({ platform });
}

function ensureProtectedDir(path, guard) {
  fs.mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!guard.windows) {
    // Tighten each level this call may have created loosely;
    // a symlink at any level refuses in assertProtected.
    try { fs.chmodSync(path, 0o700); } catch { /* asserted next */ }
  }
  guard.assertProtected(path, "directory");
}

/**
 * Journal namespace layout for one registration. Each genuinely
 * new registration gets its own namespace; prior continuity
 * evidence is preserved read-only in its own namespace, never
 * reset or relabelled.
 */
export function journalNamespaceFor(stateRoot, registrationId) {
  if (!UUID.test(registrationId ?? "")) fail("registration_id_invalid");
  const dir = join(stateRoot, "bindings", registrationId);
  return Object.freeze({
    dir,
    journalDir: join(dir, "journal"),
    anchorPath: join(dir, "continuity-anchor.json"),
    markerPath: join(dir, MARKER_NAME),
    stateStorePath: join(dir, "state-store.json"),
  });
}

function namespaceHasJournalContent(ns) {
  if (fs.existsSync(ns.anchorPath)) return true;
  return fs.existsSync(ns.journalDir) &&
    fs.readdirSync(ns.journalDir).length > 0;
}

/**
 * Once-only journal/anchor initialization for a registration.
 * A completed namespace (marker present, same registration)
 * returns as-is without re-initializing. Journal content
 * without a marker is ambiguous — a crashed or foreign genesis
 * — and is refused, never reset. An empty namespace left by a
 * failed initializer may be retried.
 */
export function initializeJournalNamespaceOnce({
  stateRoot, registrationId, journalInitializer, now = () => Date.now(),
  guard = null, platform = process.platform,
}) {
  const pathGuard = resolveGuard(guard, platform);
  const ns = journalNamespaceFor(stateRoot, registrationId);
  if (typeof journalInitializer?.initialize !== "function") {
    fail("journal_initializer_unavailable");
  }
  if (fs.existsSync(ns.markerPath)) {
    pathGuard.assertProtected(ns.markerPath, "file");
    let marker;
    try { marker = JSON.parse(fs.readFileSync(ns.markerPath, "utf8")); }
    catch { fail("journal_namespace_ambiguous"); }
    if (marker?.registrationId !== registrationId ||
        typeof marker?.journalId !== "string" || marker.journalId === "") {
      fail("journal_namespace_ambiguous");
    }
    return Object.freeze({ ...ns, journalId: marker.journalId, created: false });
  }
  if (namespaceHasJournalContent(ns)) fail("journal_namespace_ambiguous");
  ensureProtectedDir(join(stateRoot, "bindings"), pathGuard);
  ensureProtectedDir(ns.dir, pathGuard);
  ensureProtectedDir(ns.journalDir, pathGuard);
  const { journalId } = journalInitializer.initialize({
    journalDir: ns.journalDir,
    anchorPath: ns.anchorPath,
    registrationId,
  }) ?? {};
  if (typeof journalId !== "string" || journalId === "") {
    fail("journal_initialization_failed");
  }
  pathGuard.publishFile(ns.markerPath, `${JSON.stringify({
    schemaVersion: 1,
    kind: "local_node_daemon_journal_namespace",
    registrationId,
    journalId,
    initializedAtMs: now(),
  }, null, 2)}\n`);
  return Object.freeze({ ...ns, journalId, created: true });
}

function readConfigManifest(stateRoot, guard = null) {
  const path = join(stateRoot, "config", "manifest.json");
  if (!fs.existsSync(path)) return null;
  // Bootstrap guard validated before the manifest bytes are
  // consumed at all (finding 7), not after parsing them.
  if (guard) guard.assertProtected(path, "file");
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(path, "utf8")); } catch {
    fail("config_manifest_corrupt");
  }
  if (!isPlain(parsed) || parsed.schemaVersion !== 1 ||
      parsed.kind !== CONFIG_MANIFEST_KIND ||
      !Number.isInteger(parsed.revision) || parsed.revision < 1 ||
      !isPlain(parsed.files)) {
    fail("config_manifest_corrupt");
  }
  return parsed;
}

/**
 * Manifest-pointer config commit (plan §4): revision files are
 * written (temp, fsync, rename) first, then a single manifest
 * naming the revision and file digests is atomically renamed
 * last. A crash mid-publish leaves the previous manifest
 * authoritative; mixed revisions are never claimable. Same
 * revision + same digests is an idempotent re-commit; same
 * revision + different digests, or a stale revision, refuses.
 */
export function commitConfigRevision({
  stateRoot, revision, files, now = () => Date.now(),
  guard = null, platform = process.platform,
}) {
  const pathGuard = resolveGuard(guard, platform);
  if (!Number.isInteger(revision) || revision < 1) {
    fail("config_revision_invalid");
  }
  if (!isPlain(files) || Object.keys(files).length === 0) {
    fail("config_revision_invalid");
  }
  const entries = Object.entries(files).map(([name, contents]) => {
    if (!FILE_NAME.test(name) || typeof contents !== "string") {
      fail("config_revision_invalid");
    }
    return { name, contents, sha256: sha256Of(contents),
      bytes: Buffer.byteLength(contents, "utf8") };
  });
  const current = readConfigManifest(stateRoot, pathGuard);
  if (current && revision < current.revision) fail("config_revision_stale");
  if (current && revision === current.revision) {
    const same = entries.length === Object.keys(current.files).length &&
      entries.every((e) => current.files[e.name]?.sha256 === e.sha256);
    if (!same) fail("config_revision_conflict");
    return Object.freeze({ revision, manifest: current, committed: false });
  }
  const revisionDir = join(stateRoot, "config", "revisions", String(revision));
  ensureProtectedDir(join(stateRoot, "config"), pathGuard);
  ensureProtectedDir(join(stateRoot, "config", "revisions"), pathGuard);
  ensureProtectedDir(revisionDir, pathGuard);
  for (const entry of entries) {
    const target = join(revisionDir, entry.name);
    if (fs.existsSync(target)) {
      // Revision files are immutable: identical bytes from a
      // crashed publish may complete, different bytes conflict.
      pathGuard.assertProtected(target, "file");
      if (fs.readFileSync(target, "utf8") !== entry.contents) {
        fail("config_revision_conflict");
      }
      continue;
    }
    pathGuard.publishFile(target, entry.contents);
  }
  const manifest = {
    schemaVersion: 1,
    kind: CONFIG_MANIFEST_KIND,
    revision,
    files: Object.fromEntries(entries.map((e) => [
      e.name, { sha256: e.sha256, bytes: e.bytes },
    ])),
    committedAtMs: now(),
  };
  pathGuard.publishFile(join(stateRoot, "config", "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`);
  return Object.freeze({ revision, manifest, committed: true });
}

/**
 * Read the authoritative config revision through the manifest
 * pointer, verifying every file digest. Returns null when no
 * revision has been committed; a digest mismatch refuses —
 * readers never accept a mixed revision.
 */
export function readCommittedConfig(stateRoot, {
  guard = null, platform = process.platform,
} = {}) {
  const pathGuard = resolveGuard(guard, platform);
  // Consumption gate: the commit pointer passes protected-path
  // verification before it is parsed, revision files before
  // their digests are read.
  const manifest = readConfigManifest(stateRoot, pathGuard);
  if (manifest === null) return null;
  const revisionDir = join(
    stateRoot, "config", "revisions", String(manifest.revision));
  const files = {};
  for (const [name, meta] of Object.entries(manifest.files)) {
    if (!FILE_NAME.test(name)) fail("config_manifest_corrupt");
    pathGuard.assertProtected(join(revisionDir, name), "file");
    let contents;
    try { contents = fs.readFileSync(join(revisionDir, name), "utf8"); }
    catch { fail("config_manifest_digest_mismatch"); }
    if (sha256Of(contents) !== meta?.sha256) {
      fail("config_manifest_digest_mismatch");
    }
    files[name] = contents;
  }
  return Object.freeze({ revision: manifest.revision, files });
}

function validateReceipt(receipt, registrationId) {
  if (!isPlain(receipt) || receipt.registrationId !== registrationId ||
      !Number.isInteger(receipt.registrationGeneration) ||
      receipt.registrationGeneration < 1 ||
      !Number.isInteger(receipt.sessionGeneration) ||
      receipt.sessionGeneration < 0) {
    fail("registration_receipt_invalid");
  }
}

/**
 * Binding finalization, in plan order: once-only journal
 * namespace for the receipt's registration, registration cache
 * + final config commit (manifest pointer), preflight, then
 * claimable only on a full PASS (approved outstanding-check
 * write). A read-only preflight ending leaves the binding
 * finalized but not claimable, worded as such.
 */
export async function finalizeBinding({
  stateRoot, registrationId, receipt, registrationCache, finalConfig,
  revision, journalInitializer, runPreflight,
  approveOutstandingCheckWrite = false, now = () => Date.now(),
  guard = null, platform = process.platform,
}) {
  const pathGuard = resolveGuard(guard, platform);
  validateReceipt(receipt, registrationId);
  if (!isPlain(registrationCache) || !isPlain(finalConfig)) {
    fail("binding_finalization_invalid");
  }
  // The committed files must carry references, never secrets;
  // bearer/placeholder shapes refuse before anything is written.
  assertEvidenceRedacted({ registrationCache, finalConfig }, []);
  pathGuard.assertProtected(stateRoot, "directory");
  const namespace = initializeJournalNamespaceOnce({
    stateRoot, registrationId, journalInitializer, now,
    guard: pathGuard,
  });
  const committed = commitConfigRevision({
    stateRoot,
    revision,
    files: {
      "registration.json": `${canonicalJson(registrationCache)}\n`,
      "config.json": `${canonicalJson(finalConfig)}\n`,
    },
    now, guard: pathGuard,
  });
  const { evidence: rawEvidence } = await runPreflight();
  // Windows durability qualification is part of claimability:
  // a preflight PASS over an unqualified namespace is blocked.
  const evidence = pathGuard.claimable ? rawEvidence : {
    ...rawEvidence,
    blockers: [...(rawEvidence?.blockers ?? []),
      pathGuard.unavailableCode ?? "protected_path_unavailable"],
  };
  const outcome = classifyPreflightOutcome({
    evidence, approveOutstandingCheckWrite,
  });
  return Object.freeze({
    registrationId,
    journalId: namespace.journalId,
    journalCreated: namespace.created,
    configRevision: committed.revision,
    preflight: outcome,
    claimable: outcome.pass,
    state: outcome.pass
      ? "claimable"
      : outcome.expectedReadOnly
        ? "finalized_preflight_read_only"
        : "finalized_preflight_blocked",
  });
}
