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
import { createPathGuard }
  from "../../src/owned-runtime/path-guard.mjs";

export const SIM_OWNER_SID = "S-1-5-21-1000-2000-3000-1001";

export function makeWindowsFixture({
  ownerSid = SIM_OWNER_SID,
  namespacePersistence = "qualified",
  reparsePaths = new Set(),
  aclOverride = null,
  aliasFinalPath = false,
  adsPaths = new Set(),
} = {}) {
  const protectedPaths = [];
  const publishedPaths = [];
  const appendedPaths = [];
  const createdPaths = [];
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
        alternateDataStreams: adsPaths.has(path)
          ? ["simulated-stream:$DATA"] : [],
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
    // DurabilityBinding contract (packages/local-daemon
    // durability-contract): the binding's own platform is a
    // required property, compared by Journal.open against the
    // guard platform — capabilities().platform alone does not
    // satisfy it (PR #133 finding 4: entrypoint success tests
    // stopped at durability_platform_mismatch without this).
    platform: "windows",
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
    // Atomic protected creation (CREATE_NEW + DACL at creation
    // in the real binding): exclusive — an existing path is
    // EEXIST, never truncated/tightened in place — and the
    // created path is recorded so tests can prove the lock,
    // recovery slot and directories rode this boundary, not
    // plain fs. Reparse targets refuse before creation.
    provisionProtectedPath: (path, kind, policy) => {
      if (policy?.ownerSid && policy.ownerSid !== ownerSid) {
        fail("acl_owner_mismatch");
      }
      if (reparsePaths.has(path)) fail("reparse_point");
      if (kind === "directory") {
        fs.mkdirSync(path, { mode: 0o700 });
      } else if (kind === "file") {
        const fd = fs.openSync(path, "wx", 0o600);
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      } else {
        fail("protected_path_kind_invalid");
      }
      createdPaths.push(path);
      return inspector.inspect(path);
    },
    // Simulated LockFileEx single-writer lock: exclusive
    // create, release unlinks only the lock we created.
    acquireSingleWriterLock: (lockPath) => {
      if (reparsePaths.has(lockPath)) fail("reparse_point");
      let fd;
      try {
        fd = fs.openSync(lockPath, "wx", 0o600);
      } catch {
        fail("single_writer_lock_held");
      }
      fs.writeSync(fd, `${process.pid}\n`);
      fs.fsyncSync(fd);
      createdPaths.push(lockPath);
      let released = false;
      return {
        mechanism: "simulated_lockfileex",
        release() {
          if (released) return;
          released = true;
          try { fs.closeSync(fd); } catch { /* closed */ }
          try { fs.unlinkSync(lockPath); } catch { /* gone */ }
        },
      };
    },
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
    createdPaths,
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

/**
 * Guard that succeeds on the host platform: POSIX mechanics on
 * a POSIX host, the simulated qualified Windows binding on a
 * Windows host. Tests of platform-neutral mechanics (registry
 * publish/lock/recovery, config commit, close receipts) use
 * this instead of a bare createPathGuard({}) — on Windows a
 * bare guard is production-correct fail-closed, so mechanics
 * tests must inject the fixture boundary exactly as production
 * injects the native one. Returns {guard, fixture|null}.
 */
export function makeHostGuard() {
  if (process.platform !== "win32") {
    return { guard: createPathGuard({}), fixture: null };
  }
  const fixture = makeWindowsFixture();
  const guard = createPathGuard({
    platform: "win32",
    inspector: fixture.inspector,
    aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    durability: fixture.durabilityBinding,
  });
  return { guard, fixture };
}

/**
 * RuntimeRegistry constructor options for the host: guard-less
 * POSIX mechanics off Windows, fixture-guarded on Windows
 * (guard-less Windows registry construction refuses by design).
 */
export function registryOptionsForHost() {
  return process.platform === "win32"
    ? { guard: makeHostGuard().guard } : {};
}

/**
 * Composition deps carrying the simulated Windows journal
 * boundary, in the exact shape DaemonComposition consumes
 * ({durability, durabilityGuard, inspector} — the same trio
 * production wiring derives from the qualified guard).
 * Without these, Journal.open on a Windows host resolves the
 * unlinked default binding, the composition holds with no
 * journal, and restart()/delivery never run (PR #133
 * finding 4). Exported separately from the host gate so a
 * POSIX host can force the Windows boundary in simulation
 * tests; that proves fixture/interface wiring, not Windows.
 */
export function windowsCompositionDeps(fixture = makeWindowsFixture()) {
  return {
    durability: fixture.durabilityBinding,
    durabilityGuard: {
      platform: "windows",
      aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    },
    inspector: fixture.inspector,
  };
}

/** Composition deps for the host: fixture boundary on win32. */
export function compositionDepsForHost() {
  return process.platform === "win32" ? windowsCompositionDeps() : {};
}

/**
 * Create a reparse link at linkPath, privilege-aware: a file
 * symlink where the host allows it, else a directory junction
 * (junction creation needs no Windows symlink privilege, and
 * a junction is still a reparse point every tree/guard walk
 * must refuse). Returns "symlink" or "junction" so tests can
 * state which reparse shape they actually exercised; only
 * EPERM/EACCES fall back — any other error still fails.
 */
export function makeReparseLink({ fileTarget, linkPath, junctionTarget }) {
  try {
    fs.symlinkSync(fileTarget, linkPath);
    return "symlink";
  } catch (err) {
    if (err?.code !== "EPERM" && err?.code !== "EACCES") throw err;
    fs.mkdirSync(junctionTarget, { recursive: true });
    fs.symlinkSync(junctionTarget, linkPath, "junction");
    return "junction";
  }
}

/**
 * Entrypoint deps for the host: on Windows, the simulated
 * qualified boundary for provision + owned runtime, with the
 * ACL owner declared in the setup spec / owned config the way
 * production config declares it. Mutates spec/config only on
 * win32; returns {} deps on POSIX hosts.
 */
export function entrypointDepsForHost(setupSpec, ownedConfig) {
  if (process.platform !== "win32") return {};
  const fixture = makeWindowsFixture();
  setupSpec.aclOwnerSid = SIM_OWNER_SID;
  ownedConfig.ownedRuntime.durability = {
    aclOwnerSid: SIM_OWNER_SID, aclAllowSystem: false,
  };
  return {
    provisionDeps: {
      platform: "win32",
      protectPath: fixture.protectPath,
      inspector: fixture.inspector,
      durabilityBinding: fixture.durabilityBinding,
    },
    ownedDeps: {
      platform: "win32",
      inspector: fixture.inspector,
      durabilityBinding: fixture.durabilityBinding,
      // Committed-config consumption (loadConfigFile manifest
      // path) builds its bootstrap guard from ownedDeps alone,
      // with no config to derive the ACL policy from; without
      // this the guard is unclaimable and manifest consumption
      // refuses windows_protected_path_unavailable even though
      // the owned runtime itself staged fine.
      aclPolicy: { ownerSid: SIM_OWNER_SID, allowSystem: false },
    },
  };
}
