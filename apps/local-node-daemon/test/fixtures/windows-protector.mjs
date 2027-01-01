// Simulated Windows protector/inspector/durability fixture
// (PR #133 findings 11/12): realistic handle facts + protected
// DACL for the exact owner SID, and a durability binding
// reporting a qualified namespace, so successful Windows-path
// tests exercise the real guard policy on any host. This is
// simulation only — production defaults without a native
// binding still fail closed, and tests retain those cases.
//
// Realism the guard depends on: hard-link counts come from the
// real file, finalPath may carry the \\?\ alias prefix the
// native inspector reports, and publication is atomic
// (protected tmp + fsync + rename-over) with the parent
// identity pinned and the ACL owner verified — a fixture that
// silently overwrites in place would let guard regressions
// pass that real Windows would catch.
import fs from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export const SIM_OWNER_SID = "S-1-5-21-1000-2000-3000-1001";

export function makeWindowsFixture({
  ownerSid = SIM_OWNER_SID,
  namespacePersistence = "qualified",
  reparsePaths = new Set(),
  aclOverride = null,
  aliasFinalPath = false,
} = {}) {
  const protectedPaths = [];
  const publishedPaths = [];
  const appendedPaths = [];
  const identityOf = (stat) => `sim-vol:${stat.dev}:${stat.ino}`;
  const inspector = {
    inspect(path) {
      let stat = null;
      try { stat = fs.lstatSync(path); } catch { stat = null; }
      if (!stat) {
        return {
          exists: false, kind: "missing", isReparse: false,
          reparseTag: 0, hardLinkCount: 0, identity: "",
          acl: null, mode: null, alternateDataStreams: [],
          finalPath: null,
        };
      }
      return {
        exists: true,
        kind: stat.isDirectory() ? "directory" : "file",
        isReparse: reparsePaths.has(path) || stat.isSymbolicLink(),
        reparseTag: reparsePaths.has(path) ? 0xa000000c : 0,
        hardLinkCount: stat.nlink,
        identity: identityOf(stat),
        acl: aclOverride ?? {
          protectedDacl: true,
          ownerSid,
          aces: [{ sid: ownerSid, type: "allow", rights: "full" }],
        },
        mode: null,
        alternateDataStreams: [],
        finalPath: aliasFinalPath ? `\\\\?\\${path}` : path,
      };
    },
  };
  const fail = (code) => {
    const e = new Error(code);
    e.code = code;
    throw e;
  };
  // Protected publication mechanic: refuse reparse targets,
  // write a sibling tmp, flush it, rename over the target,
  // then verify the published file is the one just written.
  const publish = (path, bytes, parentIdentity = null) => {
    if (reparsePaths.has(path)) fail("reparse_point");
    const parent = dirname(path);
    if (parentIdentity != null) {
      let parentStat = null;
      try { parentStat = fs.lstatSync(parent); } catch { /* below */ }
      if (!parentStat || identityOf(parentStat) !== parentIdentity) {
        fail("protected_path_replaced");
      }
    }
    const tmp = `${path}.sim-tmp-${process.pid}-${randomUUID()}`;
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, path);
    const written = fs.readFileSync(path);
    if (!written.equals(Buffer.isBuffer(bytes)
      ? bytes : Buffer.from(String(bytes), "utf8"))) {
      fail("publish_verify_failed");
    }
    publishedPaths.push(path);
  };
  const durabilityBinding = {
    capabilities: () => ({
      platform: "windows",
      nativeAvailable: true,
      handleBasedInspector: true,
      osReleasedSingleWriterLock: true,
      appendFlush: true,
      anchorPublication: true,
      atomicProtectedCreation: true,
      processKillRecovery: true,
      powerLossDurability: "not_claimed",
      namespacePersistence,
      guaranteeScope: "simulated qualified binding (test fixture)",
    }),
    publishProtectedFile: (path, bytes, aclPolicy) => {
      if (aclPolicy?.ownerSid && aclPolicy.ownerSid !== ownerSid) {
        fail("acl_owner_mismatch");
      }
      publish(path, bytes);
    },
    publishAnchor: (path, bytes, parentIdentity) => {
      publish(path, bytes, parentIdentity);
      return { state: "published_verified",
        namespacePersistenceClaimed: namespacePersistence === "qualified" };
    },
    inspectPath: (path) => inspector.inspect(path),
    // Simulated handle-based append: refuse reparse targets,
    // append + flush, record the path so tests can prove the
    // guarded boundary (not plain fs) carried the bytes.
    openAppend: (path) => {
      if (reparsePaths.has(path)) fail("reparse_point");
      let closed = false;
      return {
        appendAndFlush(bytes) {
          if (closed) fail("journal_closed");
          const fd = fs.openSync(path, "a", 0o600);
          try {
            fs.writeSync(fd, bytes);
            fs.fsyncSync(fd);
          } finally { fs.closeSync(fd); }
          appendedPaths.push(path);
        },
        close() { closed = true; },
      };
    },
  };
  return {
    platform: "win32",
    ownerSid,
    protectedPaths,
    publishedPaths,
    appendedPaths,
    protectPath(path, sid) {
      if (sid !== ownerSid) {
        const e = new Error("acl_owner_mismatch");
        e.code = "acl_owner_mismatch";
        throw e;
      }
      protectedPaths.push(path);
    },
    inspector,
    durabilityBinding,
  };
}

/** Provision deps that succeed on the host platform. */
export function provisionDepsForHost(spec) {
  if (process.platform !== "win32") return {};
  spec.aclOwnerSid = SIM_OWNER_SID;
  const fixture = makeWindowsFixture();
  return {
    platform: "win32",
    protectPath: fixture.protectPath,
    inspector: fixture.inspector,
    durabilityBinding: fixture.durabilityBinding,
  };
}
