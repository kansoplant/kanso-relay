// Protected evidence output (PR #131 finding 1): preflight is a
// read-only proof except the evidence JSON and the one disclosed
// outstanding-check write, so the evidence destination must never
// be able to destroy the state it just validated. The destination
// is canonicalized and checked against every protected runtime
// path (config, journal dir + segments, continuity anchor, state
// store, registration, helper, rollout, codex home, credential
// files, gatekeeper budget) BEFORE the disclosed server write,
// links/hardlink aliases are refused, and the write itself is
// atomic: a fresh O_EXCL tmp file in the destination directory
// (created through the Windows durability binding's protected
// creation when available, so the DACL is set at creation rather
// than mode bits pretending to be an ACL policy), fsync, rename
// over the destination, directory fsync where the platform
// supports it. An existing plain evidence file may be replaced
// atomically; nothing is ever truncated in place.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

const WINDOWS_ABSOLUTE = /^([A-Za-z]:[\\/]|\\\\)/;
const resolveConfigPath = (configDir, value) =>
  isAbsolute(value) || WINDOWS_ABSOLUTE.test(value)
    ? value : resolve(configDir, value);

/** Every path evidence must never collide with or live under. */
export function protectedPaths({ cfg, configPath }) {
  const configDir = dirname(resolve(configPath));
  const composition = cfg?.composition ?? null;
  const files = [resolve(configPath)];
  const dirs = [];
  if (composition) {
    dirs.push(resolveConfigPath(configDir, composition.journalDir));
    files.push(
      resolveConfigPath(configDir, composition.continuityAnchorPath),
      resolveConfigPath(configDir, composition.stateStorePath),
      resolveConfigPath(configDir, composition.registrationPath),
    );
    const launcher = composition.launcher;
    if (launcher) {
      files.push(
        resolveConfigPath(configDir, launcher.helper.path),
        resolveConfigPath(configDir, launcher.helper.rolloutPath),
      );
      dirs.push(resolveConfigPath(configDir, launcher.helper.codexHome));
      for (const ref of [
        launcher.credentials.agentTokenRef,
        launcher.credentials.nodeTokenRef,
        launcher.pool.credentialRef,
      ]) {
        if (ref?.kind === "dpapi-file") files.push(ref.path);
      }
    }
  }
  if (cfg?.gatekeeper?.budgetRoot) dirs.push(resolve(cfg.gatekeeper.budgetRoot));
  if (cfg?.gatekeeper?.statePath) {
    files.push(resolveConfigPath(configDir, cfg.gatekeeper.statePath));
  }
  return { files, dirs };
}

function canonical(p, platform) {
  let out = resolve(p);
  try { out = fs.realpathSync(out); } catch { /* not existing yet */ }
  return platform === "win32" ? out.toLowerCase() : out;
}

function canonicalDestination(evidencePath, platform) {
  const absolute = resolve(evidencePath);
  const parent = dirname(absolute);
  let realParent;
  try {
    realParent = fs.realpathSync(parent);
  } catch {
    return null;
  }
  const joined = join(realParent, absolute.slice(parent.length + 1));
  return platform === "win32" ? joined.toLowerCase() : joined;
}

function inodeOf(p) {
  try {
    const st = fs.statSync(p);
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

/**
 * Validate the evidence destination. Returns {ok:true, path} with
 * the absolute path to write, or {ok:false, code}. Rejects:
 * missing/non-directory parent, destination that is a link,
 * directory, special file or hardlink, any alias (canonical path
 * or same inode) of a protected file, and any path under a
 * protected directory (journal, codex home, budget root).
 */
export function validateEvidenceDestination({
  evidencePath, cfg, configPath, platform = process.platform,
}) {
  const unsafe = { ok: false, code: "evidence_path_unsafe" };
  if (typeof evidencePath !== "string" || evidencePath.trim() === "") {
    return unsafe;
  }
  const absolute = resolve(evidencePath);
  const parent = dirname(absolute);
  let parentStat;
  try {
    parentStat = fs.lstatSync(parent);
  } catch {
    return unsafe;
  }
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    return unsafe;
  }
  let destStat = null;
  try {
    destStat = fs.lstatSync(absolute);
  } catch { /* absent is fine */ }
  if (destStat &&
      (!destStat.isFile() || destStat.isSymbolicLink() ||
        destStat.nlink !== 1)) {
    return unsafe;
  }
  const dest = canonicalDestination(absolute, platform);
  if (!dest) return unsafe;
  const { files, dirs } = protectedPaths({ cfg, configPath });
  for (const dir of dirs) {
    const protectedDir = canonical(dir, platform);
    if (dest === protectedDir || dest.startsWith(protectedDir + sep) ||
        (platform === "win32" &&
          dest.startsWith(protectedDir.replaceAll("/", "\\") + "\\"))) {
      return unsafe;
    }
  }
  const destInode = destStat ? inodeOf(absolute) : null;
  for (const file of files) {
    if (dest === canonical(file, platform)) return unsafe;
    if (destInode && destInode === inodeOf(file)) return unsafe;
  }
  return { ok: true, path: absolute };
}

/**
 * Atomically write evidence contents to a validated destination.
 * Re-validates immediately before the rename so a destination
 * swapped for a link/protected alias after the first check is
 * still refused. Throws a coded error on any failure; the tmp
 * file is always cleaned up and the destination is never left
 * truncated.
 */
export function writeEvidenceAtomic({
  evidencePath, contents, cfg, configPath,
  platform = process.platform, durabilityBinding = null,
  aclPolicy = null,
}) {
  const fail = () => {
    const e = new Error("evidence_unwritable");
    e.code = "evidence_unwritable";
    throw e;
  };
  const checked = validateEvidenceDestination({
    evidencePath, cfg, configPath, platform,
  });
  if (!checked.ok) fail();
  const dest = checked.path;
  const tmp = join(
    dirname(dest),
    `.evidence-${randomBytes(8).toString("hex")}.tmp`);
  try {
    if (durabilityBinding?.provisionProtectedPath && aclPolicy) {
      // Windows: protected DACL set atomically at creation.
      durabilityBinding.provisionProtectedPath(tmp, "file", aclPolicy);
      const fd = fs.openSync(tmp, "w");
      try {
        fs.writeSync(fd, contents);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      const fd = fs.openSync(tmp, "wx", 0o600);
      try {
        fs.writeSync(fd, contents);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    const rechecked = validateEvidenceDestination({
      evidencePath: dest, cfg, configPath, platform,
    });
    if (!rechecked.ok) fail();
    fs.renameSync(tmp, dest);
    if (platform !== "win32") {
      const dirFd = fs.openSync(dirname(dest), "r");
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already renamed/gone */ }
    if (err?.code === "evidence_unwritable") throw err;
    fail();
  }
  return dest;
}
