// Simulated Windows protector/inspector/durability fixture
// (PR #133 finding 11): realistic handle facts + protected
// DACL for the exact owner SID, and a durability binding
// reporting a qualified namespace, so successful Windows-path
// tests exercise the real guard policy on any host. This is
// simulation only — production defaults without a native
// binding still fail closed, and tests retain those cases.
import fs from "node:fs";

export const SIM_OWNER_SID = "S-1-5-21-1000-2000-3000-1001";

export function makeWindowsFixture({
  ownerSid = SIM_OWNER_SID,
  namespacePersistence = "qualified",
  reparsePaths = new Set(),
  aclOverride = null,
} = {}) {
  const protectedPaths = [];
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
        isReparse: reparsePaths.has(path),
        reparseTag: reparsePaths.has(path) ? 0xa000000c : 0,
        hardLinkCount: 1,
        identity: `sim-vol:${stat.dev}:${stat.ino}`,
        acl: aclOverride ?? {
          protectedDacl: true,
          ownerSid,
          aces: [{ sid: ownerSid, type: "allow", rights: "full" }],
        },
        mode: null,
        alternateDataStreams: [],
        finalPath: path,
      };
    },
  };
  const publish = (path, bytes) => {
    const fd = fs.openSync(path, "w", 0o600);
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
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
    publishProtectedFile: publish,
    publishAnchor: (path, bytes) => {
      publish(path, bytes);
      return { state: "published_verified",
        namespacePersistenceClaimed: namespacePersistence === "qualified" };
    },
    inspectPath: (path) => inspector.inspect(path),
  };
  return {
    platform: "win32",
    ownerSid,
    protectedPaths,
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
