// Registry with manifest commit pointer (plan v0.5 §4).
// Each revision writes its files (temp, fsync, rename) into
// revisions/<n>/, then a single manifest naming the revision
// and every file digest is atomically renamed last. Readers
// accept only a manifest whose digests all match: a crash
// mid-publish leaves the previous manifest authoritative and a
// mixed revision is never claimable. The per-agent local
// sequence counter lives in the same published state, is
// durable before it is handed out, and is never reset.
import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { RuntimeCode, fail, isNonEmptyString, isPlainObject }
  from "./errors.mjs";
import { RUNTIME_SCHEMA_VERSION } from "./proof.mjs";
import { isClaimableState } from "./lifecycle.mjs";

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const SAFE_NAME = /^[a-z][a-z0-9_-]*\.json$/;

function writeDurable(filePath, bytes) {
  const tmp = `${filePath}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(tmp, bytes, { mode: 0o600 });
  // "r+", not "r": Windows fsync needs a writable handle (same
  // pattern as composition/state-store).
  const fd = fs.openSync(tmp, "r+");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, filePath);
  if (process.platform !== "win32") {
    const dirFd = fs.openSync(path.dirname(filePath), "r");
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  }
}

const emptyState = () => ({
  schemaVersion: RUNTIME_SCHEMA_VERSION,
  counters: {},
  launches: {},
});

export class RuntimeRegistry {
  #dir;
  #lockFd = null;

  constructor(dir) {
    if (!isNonEmptyString(dir)) fail(RuntimeCode.REGISTRY_CORRUPT);
    this.#dir = dir;
    fs.mkdirSync(path.join(dir, "revisions"), { recursive: true });
  }

  /** Single-supervisor instance lock; second holder fails closed. */
  acquireLock() {
    if (this.#lockFd !== null) fail(RuntimeCode.REGISTRY_LOCKED);
    let fd;
    try {
      fd = fs.openSync(path.join(this.#dir, "supervisor.lock"),
        "wx", 0o600);
    } catch (e) {
      fail(e?.code === "EEXIST"
        ? RuntimeCode.REGISTRY_LOCKED : RuntimeCode.REGISTRY_CORRUPT);
    }
    fs.writeSync(fd, `${JSON.stringify({ pid: process.pid })}\n`);
    fs.fsyncSync(fd);
    this.#lockFd = fd;
    let released = false;
    return Object.freeze({
      release: () => {
        if (released) return;
        released = true;
        this.#lockFd = null;
        try { fs.closeSync(fd); } catch { /* already closed */ }
        try {
          fs.unlinkSync(path.join(this.#dir, "supervisor.lock"));
        } catch { /* leftover fails closed next start */ }
      },
    });
  }

  /**
   * Read the committed revision. Returns {ok:true, revision,
   * files} only when every digest matches; a mismatch is a
   * mixed revision: ok:false and never claimable. No manifest
   * yet is revision 0 with no files (nothing claimable).
   */
  read() {
    const manifestPath = path.join(this.#dir, "manifest.json");
    if (!fs.existsSync(manifestPath)) {
      return { ok: true, revision: 0, files: {}, claimable: false };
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
    const files = {};
    for (const [name, digest] of Object.entries(manifest.files)) {
      if (!SAFE_NAME.test(name)) {
        return { ok: false, code: RuntimeCode.REGISTRY_CORRUPT,
          claimable: false };
      }
      let bytes;
      try {
        bytes = fs.readFileSync(path.join(
          this.#dir, "revisions", String(manifest.revision), name));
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

  /** Publish one revision; manifest rename is the commit point. */
  publish(files, nowMs = Date.now()) {
    const current = this.read();
    if (!current.ok) fail(current.code);
    const revision = current.revision + 1;
    const revDir = path.join(this.#dir, "revisions", String(revision));
    fs.mkdirSync(revDir, { recursive: true });
    const digests = {};
    for (const [name, value] of Object.entries(files)) {
      if (!SAFE_NAME.test(name)) fail(RuntimeCode.REGISTRY_CORRUPT);
      const bytes = Buffer.from(JSON.stringify(value), "utf8");
      writeDurable(path.join(revDir, name), bytes);
      digests[name] = sha256(bytes);
    }
    // Commit pointer last: until this rename, the previous
    // manifest (previous revision) remains authoritative.
    writeDurable(path.join(this.#dir, "manifest.json"),
      Buffer.from(JSON.stringify({
        schemaVersion: RUNTIME_SCHEMA_VERSION,
        revision, files: digests, publishedAtMs: nowMs,
      }), "utf8"));
    return revision;
  }

  #loadState() {
    const read = this.read();
    if (!read.ok) fail(read.code);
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
    return isClaimableState(record?.state);
  }

  snapshot() {
    const read = this.read();
    if (!read.ok) return { ok: false, code: read.code, claimable: false };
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
