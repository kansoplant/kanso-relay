// Registry with manifest commit pointer (plan v0.5 §4).
// Each revision writes its files into revisions/<n>/, then a
// single manifest naming the revision and every file digest is
// published last. Readers accept only a manifest whose digests
// all match: a crash mid-publish leaves the previous manifest
// authoritative and a mixed revision is never claimable. The
// per-agent local sequence counter lives in the same published
// state, is durable before it is handed out, and is never reset.
//
// Publication boundary (PR #133 finding 7): when a path guard
// is injected (owned-runtime wiring always injects one), every
// registry/lock/revision/manifest publication routes through it
// — POSIX atomic write+fsync file+parent with owner-only modes,
// Windows only through the qualified native durability binding,
// ancestor identity pinned across check+write. On Windows with
// no guard at all, publication refuses instead of falling back
// to plain fs with a skipped parent fsync. Guard-less POSIX
// keeps the same durable mechanics locally.
//
// Lock ownership (finding 4): exclusive-create is the atomic
// claim; the exact token + file identity are verified after
// creation, before every publish (fencing), and before unlink
// on release. Crash recovery is single-winner through an
// exclusive-create recovery slot naming the exact stale token +
// identity: a second recoverer (or a fresh acquirer) cannot
// rename or replace a lock that changed under it.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { RuntimeCode, fail, isNonEmptyString, isPlainObject }
  from "./errors.mjs";
import { RUNTIME_SCHEMA_VERSION } from "./proof.mjs";
import { canTransition, isClaimableState } from "./lifecycle.mjs";
import { RegistryLock } from "./registry-lock.mjs";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const SAFE_NAME = /^[a-z][a-z0-9_-]*\.json$/;

function writeDurablePosix(filePath, bytes) {
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(tmp, bytes, { mode: 0o600 });
  // "r+", not "r": Windows fsync needs a writable handle (same
  // pattern as composition/state-store).
  const fd = fs.openSync(tmp, "r+");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, filePath);
  const dirFd = fs.openSync(path.dirname(filePath), "r");
  try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
}

const emptyState = () => ({
  schemaVersion: RUNTIME_SCHEMA_VERSION,
  counters: {},
  launches: {},
});

export class RuntimeRegistry {
  #dir;
  #guard;
  #platform;
  #lock;

  get holdsLock() { return this.#lock.holdsLock; }
  get #windows() {
    return this.#guard?.windows ?? this.#platform === "win32";
  }
  constructor(dir, { guard = null, platform = process.platform } = {}) {
    if (!isNonEmptyString(dir)) fail(RuntimeCode.REGISTRY_CORRUPT);
    this.#dir = dir;
    this.#guard = guard;
    this.#platform = platform;
    this.#lock = new RegistryLock(dir,
      { guard, windows: this.#windows });
    fs.mkdirSync(path.join(dir, "revisions"),
      { recursive: true, mode: 0o700 });
    if (guard && !guard.windows) {
      // Tighten the dirs this registry owns so guard consumption
      // verifies instead of refusing a default-mode tree; a
      // symlink at either level refuses, never chmod-through.
      for (const p of [dir, path.join(dir, "revisions")]) {
        if (fs.lstatSync(p).isSymbolicLink()) {
          fail(RuntimeCode.REGISTRY_CORRUPT, "registry_dir_alias");
        }
        fs.chmodSync(p, 0o700);
      }
    }
  }

  #requireBoundary() {
    if (this.#windows && !this.#guard) {
      fail("windows_protected_path_unavailable", "registry_guard");
    }
  }

  #assertDir(p) {
    return this.#guard?.assertProtected(p, "directory") ?? null;
  }

  #ensureDir(p) {
    fs.mkdirSync(p, { recursive: true, mode: 0o700 });
    if (this.#guard && !this.#guard.windows) {
      if (fs.lstatSync(p).isSymbolicLink()) {
        fail(RuntimeCode.REGISTRY_CORRUPT, "registry_dir_alias");
      }
      fs.chmodSync(p, 0o700);
    }
    return this.#assertDir(p);
  }

  #publishFile(p, bytes) {
    this.#requireBoundary();
    if (this.#guard) this.#guard.publishFile(p, bytes);
    else writeDurablePosix(p, bytes);
  }

  /** Single-supervisor instance lock; second holder fails closed. */
  acquireLock() { return this.#lock.acquire(); }

  /** Release this instance's lock; only unlinks our exact file. */
  releaseLock() { return this.#lock.release(); }

  /** Single-winner crash recovery; see registry-lock.mjs. */
  recoverLock(options = {}) { return this.#lock.recover(options); }

  /**
   * Read the committed revision. Returns {ok:true, revision,
   * files} only when every digest matches; a mismatch is a
   * mixed revision: ok:false and never claimable. No manifest
   * yet is revision 0 with no files (nothing claimable). With
   * a guard, manifest + revision files pass protected-path
   * verification before their bytes are trusted.
   */
  read() {
    const manifestPath = path.join(this.#dir, "manifest.json");
    try {
      if (this.#guard) this.#assertDir(this.#dir);
      if (!fs.existsSync(manifestPath)) {
        // A missing commit pointer over existing revision files
        // is corruption (continuity would reset), never a fresh
        // registry. Only a truly empty revisions tree is new.
        if (this.#revisionStateExists()) {
          return { ok: false, code: RuntimeCode.REGISTRY_CORRUPT,
            claimable: false };
        }
        return { ok: true, revision: 0, files: {}, claimable: false };
      }
      if (this.#guard) {
        this.#guard.assertProtected(manifestPath, "file");
      }
    } catch (err) {
      return { ok: false,
        code: err?.code ?? RuntimeCode.REGISTRY_CORRUPT,
        claimable: false };
    }
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch {
      return { ok: false, code: RuntimeCode.REGISTRY_CORRUPT,
        claimable: false };
    }
    if (!isPlainObject(manifest) ||
        manifest.schemaVersion !== RUNTIME_SCHEMA_VERSION ||
        !Number.isInteger(manifest.revision) ||
        manifest.revision < 1 || !isPlainObject(manifest.files)) {
      return { ok: false, code: RuntimeCode.REGISTRY_CORRUPT,
        claimable: false };
    }
    const revDir = path.join(
      this.#dir, "revisions", String(manifest.revision));
    const files = {};
    for (const [name, digest] of Object.entries(manifest.files)) {
      if (!SAFE_NAME.test(name)) {
        return { ok: false, code: RuntimeCode.REGISTRY_CORRUPT,
          claimable: false };
      }
      try {
        if (this.#guard) {
          this.#assertDir(revDir);
          this.#guard.assertProtected(path.join(revDir, name), "file");
        }
      } catch (err) {
        return { ok: false,
          code: err?.code ?? RuntimeCode.REGISTRY_CORRUPT,
          claimable: false };
      }
      let bytes;
      try {
        bytes = fs.readFileSync(path.join(revDir, name));
      } catch {
        return { ok: false, code: RuntimeCode.REGISTRY_MIXED_REVISION,
          claimable: false };
      }
      if (sha256(bytes) !== digest) {
        return { ok: false, code: RuntimeCode.REGISTRY_MIXED_REVISION,
          claimable: false };
      }
      try { files[name] = JSON.parse(bytes.toString("utf8")); }
      catch {
        return { ok: false, code: RuntimeCode.REGISTRY_CORRUPT,
          claimable: false };
      }
    }
    return { ok: true, revision: manifest.revision, files,
      claimable: true };
  }

  #revisionDirs() {
    try {
      return fs.readdirSync(path.join(this.#dir, "revisions"),
        { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^\d+$/.test(e.name))
        .map((e) => Number(e.name));
    } catch { return []; }
  }

  #revisionStateExists() {
    return this.#revisionDirs().some((rev) => {
      try {
        return fs.readdirSync(path.join(
          this.#dir, "revisions", String(rev))).length > 0;
      } catch { return true; }
    });
  }

  /**
   * Publish one revision; manifest rename is the commit point.
   * Writes require this instance to hold the lifetime lock
   * (fencing re-verified before the commit pointer moves), so
   * two supervisors can never interleave registry state.
   * Ancestor identities are pinned across the write.
   */
  publish(files, nowMs = Date.now()) {
    if (!this.holdsLock) fail(RuntimeCode.REGISTRY_LOCKED, "write");
    this.#lock.verifyOwnership();
    const current = this.read();
    if (!current.ok) fail(current.code);
    // Never overwrite an orphan revision from a crashed publish.
    const revision = Math.max(current.revision,
      ...this.#revisionDirs(), 0) + 1;
    const revisionsDir = path.join(this.#dir, "revisions");
    const revDir = path.join(revisionsDir, String(revision));
    const dirFacts = this.#ensureDir(this.#dir);
    const revisionsFacts = this.#ensureDir(revisionsDir);
    this.#ensureDir(revDir);
    const digests = {};
    for (const [name, value] of Object.entries(files)) {
      if (!SAFE_NAME.test(name)) fail(RuntimeCode.REGISTRY_CORRUPT);
      const bytes = Buffer.from(JSON.stringify(value), "utf8");
      this.#publishFile(path.join(revDir, name), bytes);
      digests[name] = sha256(bytes);
    }
    // Ancestor pin + lock fencing re-verified immediately
    // before the commit pointer is published.
    if (this.#guard) {
      const dirNow = this.#assertDir(this.#dir);
      const revisionsNow = this.#assertDir(revisionsDir);
      if ((dirFacts?.identity && dirNow?.identity &&
            dirNow.identity !== dirFacts.identity) ||
          (revisionsFacts?.identity && revisionsNow?.identity &&
            revisionsNow.identity !== revisionsFacts.identity)) {
        fail(RuntimeCode.REGISTRY_CORRUPT, "ancestor_replaced");
      }
    }
    this.#lock.verifyOwnership();
    this.#publishFile(path.join(this.#dir, "manifest.json"),
      Buffer.from(JSON.stringify({
        schemaVersion: RUNTIME_SCHEMA_VERSION,
        revision, files: digests, publishedAtMs: nowMs,
      }), "utf8"));
    return revision;
  }

  #loadState() {
    const read = this.read();
    if (!read.ok) fail(read.code);
    if (read.revision > 0 && !read.files["registry.json"]) {
      fail(RuntimeCode.REGISTRY_CORRUPT, "state_missing");
    }
    const state = read.files["registry.json"] ?? emptyState();
    if (!isPlainObject(state) ||
        state.schemaVersion !== RUNTIME_SCHEMA_VERSION ||
        !isPlainObject(state.counters) ||
        !isPlainObject(state.launches)) {
      fail(RuntimeCode.REGISTRY_CORRUPT);
    }
    return state;
  }

  #saveState(state, nowMs) {
    this.publish({ "registry.json": state }, nowMs);
  }

  /**
   * Mint launchId + durable monotonic localSessionSequence for
   * an agent and persist the spawn_intent record in the same
   * publish, before either value is handed out. A corrupt or
   * mixed registry mints nothing (fail closed, no reset).
   */
  mintLaunch({ agentId, launchId = randomUUID(), buildRecord, nowMs }) {
    if (!isNonEmptyString(agentId) || !isNonEmptyString(launchId)) {
      fail(RuntimeCode.SEQUENCE_UNAVAILABLE);
    }
    const state = this.#loadState();
    if (state.launches[launchId]) {
      fail(RuntimeCode.SEQUENCE_UNAVAILABLE, "launch_id_reused");
    }
    const sequence = (state.counters[agentId] ?? 0) + 1;
    const record = buildRecord({ launchId, localSessionSequence: sequence });
    state.counters[agentId] = sequence;
    state.launches[launchId] = record;
    this.#saveState(state, nowMs);
    return record;
  }

  /** Persist one launch record transition (durable before next step). */
  saveLaunch(record, nowMs = Date.now()) {
    const state = this.#loadState();
    const known = state.launches[record.launchId];
    if (!known || known.localSessionSequence !==
        record.localSessionSequence || known.agentId !== record.agentId) {
      fail(RuntimeCode.REGISTRY_CORRUPT, "launch_identity");
    }
    // Same-state saves persist metadata (settlement attempts,
    // delivery block); state changes must follow the lifecycle.
    if (known.state !== record.state &&
        !canTransition(known.state, record.state)) {
      fail(RuntimeCode.INVALID_TRANSITION,
        `${known.state}->${record.state}`);
    }
    state.launches[record.launchId] = record;
    this.#saveState(state, nowMs);
    return record;
  }

  launch(launchId) {
    return this.#loadState().launches[launchId] ?? null;
  }

  /** Claimable only from a digest-verified manifest at `active`. */
  isClaimable(launchId) {
    const read = this.read();
    if (!read.ok || !read.claimable) return false;
    const record = read.files["registry.json"]?.launches?.[launchId];
    return isClaimableState(record?.state) &&
      !record?.deliveryBlock &&
      record?.settlement?.unresolved !== true;
  }

  /** Full persisted launch records, for recovery reconciliation. */
  listLaunches() {
    return Object.values(this.#loadState().launches)
      .map((r) => structuredClone(r))
      .sort((a, b) =>
        a.localSessionSequence - b.localSessionSequence);
  }

  snapshot() {
    const read = this.read();
    if (!read.ok) return { ok: false, code: read.code, claimable: false };
    if (read.revision > 0 && !read.files["registry.json"]) {
      fail(RuntimeCode.REGISTRY_CORRUPT, "state_missing");
    }
    const state = read.files["registry.json"] ?? emptyState();
    return {
      ok: true, revision: read.revision,
      counters: { ...state.counters },
      launches: Object.values(state.launches).map((r) => ({
        launchId: r.launchId, agentId: r.agentId,
        localSessionSequence: r.localSessionSequence, state: r.state,
      })),
    };
  }
}
