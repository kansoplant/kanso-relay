// Typed Codex permission-profile validation + narrowing
// (PR #133 finding 8). The provider profile is not an arbitrary
// JSON bag: only network.enabled and filesystem read/write/deny
// entries exist, and a human grant may only narrow the exact
// request. Unknown keys, mistyped values, broader paths, a
// read->write upgrade, network false->true, or dropping a deny
// carve-out all fail closed. Legacy read/write lists and the
// canonical entries list are two projections of one capability
// set; both are checked against the union of what was asked.
import path from "node:path";
import { isNonEmptyString, isPlainObject } from "./errors.mjs";

const MAX_ENTRIES = 256;
const MAX_PATH = 4096;
const ACCESS_RANK = Object.freeze({ read: 1, write: 2 });
const SPECIAL_KINDS = new Set([
  "root", "minimal", "project_roots", "current_working_directory",
  "tmpdir", "slash_tmp", "unknown",
]);

const exactKeys = (obj, allowed) =>
  Object.keys(obj).every((k) => allowed.includes(k));

function isAbsoluteAny(p) {
  return isNonEmptyString(p) && p.length <= MAX_PATH &&
    !p.includes("\0") &&
    (path.posix.isAbsolute(p) || path.win32.isAbsolute(p));
}

/** Lexical path containment, Windows- and POSIX-shaped. */
export function pathWithin(child, parent) {
  if (!isAbsoluteAny(child) || !isAbsoluteAny(parent)) return false;
  const win = path.win32.isAbsolute(child) ||
    path.win32.isAbsolute(parent);
  const impl = win ? path.win32 : path.posix;
  if (win && (!path.win32.isAbsolute(child) ||
      !path.win32.isAbsolute(parent))) return false;
  let c = impl.normalize(child);
  let p = impl.normalize(parent);
  if (win) { c = c.toLowerCase(); p = p.toLowerCase(); }
  if (c === p) return true;
  const root = impl.parse(p).root;
  if (p === root) return c.startsWith(root);
  return c.startsWith(p.endsWith(impl.sep) ? p : p + impl.sep);
}

function validPathList(value) {
  if (value === null || value === undefined) return true;
  return Array.isArray(value) && value.length <= MAX_ENTRIES &&
    value.every(isAbsoluteAny) &&
    new Set(value).size === value.length;
}

function validSpecial(value) {
  if (!isPlainObject(value) || !SPECIAL_KINDS.has(value.kind)) {
    return false;
  }
  if (!exactKeys(value, ["kind", "subpath", "path"])) return false;
  if (value.subpath !== undefined && value.subpath !== null &&
      (!isNonEmptyString(value.subpath) ||
        value.subpath.length > MAX_PATH ||
        value.subpath.split(/[\\/]/).includes(".."))) return false;
  if (value.kind === "unknown") {
    return isNonEmptyString(value.path);
  }
  return value.path === undefined;
}

function validEntryPath(value) {
  if (!isPlainObject(value)) return false;
  if (value.type === "path") {
    return exactKeys(value, ["type", "path"]) &&
      isAbsoluteAny(value.path);
  }
  if (value.type === "glob_pattern") {
    return exactKeys(value, ["type", "pattern"]) &&
      isNonEmptyString(value.pattern) &&
      value.pattern.length <= MAX_PATH && !value.pattern.includes("\0");
  }
  if (value.type === "special") {
    return exactKeys(value, ["type", "value"]) &&
      validSpecial(value.value);
  }
  return false;
}

function validEntries(value) {
  if (value === undefined || value === null) return true;
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return false;
  const seen = new Set();
  for (const entry of value) {
    if (!isPlainObject(entry) ||
        !exactKeys(entry, ["path", "access"]) ||
        !["read", "write", "deny"].includes(entry.access) ||
        !validEntryPath(entry.path)) return false;
    const key = JSON.stringify(entry);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

/**
 * Full typed shape of a requested/granted permission profile.
 * Request side carries network/fileSystem as nullable fields;
 * grant side may omit either. Anything else is malformed.
 */
export function isValidPermissionProfile(profile) {
  if (!isPlainObject(profile) ||
      !exactKeys(profile, ["network", "fileSystem"])) return false;
  const { network, fileSystem } = profile;
  if (network !== undefined && network !== null) {
    if (!isPlainObject(network) ||
        !exactKeys(network, ["enabled"]) ||
        !(network.enabled === undefined || network.enabled === null ||
          typeof network.enabled === "boolean")) return false;
  }
  if (fileSystem !== undefined && fileSystem !== null) {
    if (!isPlainObject(fileSystem) ||
        !exactKeys(fileSystem,
          ["read", "write", "entries", "globScanMaxDepth"]) ||
        !validPathList(fileSystem.read) ||
        !validPathList(fileSystem.write) ||
        !validEntries(fileSystem.entries)) return false;
    const depth = fileSystem.globScanMaxDepth;
    if (depth !== undefined && depth !== null &&
        (!Number.isInteger(depth) || depth < 1 || depth > 64)) {
      return false;
    }
  }
  return true;
}

/** Capability set: [{access, path}] from both projections. */
function capabilities(profile) {
  const fs = profile?.fileSystem;
  if (!isPlainObject(fs)) return [];
  const out = [];
  for (const p of fs.read ?? []) out.push({ access: "read", path: p });
  for (const p of fs.write ?? []) out.push({ access: "write", path: p });
  for (const entry of fs.entries ?? []) {
    if (entry.access !== "deny" && entry.path.type === "path") {
      out.push({ access: entry.access, path: entry.path.path });
    }
  }
  return out;
}

function entryCovered(entry, requested) {
  const reqFs = requested?.fileSystem;
  const reqEntries = isPlainObject(reqFs) ? reqFs.entries ?? [] : [];
  if (entry.access === "deny") {
    // A deny carve-out may only be echoed exactly; a different
    // deny is not a narrowing of the asked profile.
    return reqEntries.some((r) =>
      JSON.stringify(r) === JSON.stringify(entry));
  }
  if (entry.path.type === "path") {
    return capabilities(requested).some((cap) =>
      ACCESS_RANK[cap.access] >= ACCESS_RANK[entry.access] &&
      pathWithin(entry.path.path, cap.path));
  }
  // Glob/special paths: no containment inference, exact echo of
  // a requested entry with at least the granted access only.
  return reqEntries.some((r) =>
    r.access !== "deny" &&
    ACCESS_RANK[r.access] >= ACCESS_RANK[entry.access] &&
    JSON.stringify(r.path) === JSON.stringify(entry.path));
}

/**
 * True only when `granted` is a typed subset of `requested`:
 * network never turns on, every granted path/entry is covered
 * by a requested capability of at least that access, every
 * requested deny entry is retained exactly, and the glob scan
 * bound never grows.
 */
export function isPermissionNarrowing(requested, granted) {
  if (!isValidPermissionProfile(requested) ||
      !isValidPermissionProfile(granted)) return false;
  if (granted.network?.enabled === true &&
      requested.network?.enabled !== true) return false;
  const reqFs = requested.fileSystem;
  const grantFs = granted.fileSystem;
  if (isPlainObject(grantFs)) {
    const caps = capabilities(requested);
    for (const access of ["read", "write"]) {
      for (const p of grantFs[access] ?? []) {
        if (!caps.some((cap) =>
          ACCESS_RANK[cap.access] >= ACCESS_RANK[access] &&
          pathWithin(p, cap.path))) return false;
      }
    }
    for (const entry of grantFs.entries ?? []) {
      if (!entryCovered(entry, requested)) return false;
    }
    const depth = grantFs.globScanMaxDepth;
    if (depth !== undefined && depth !== null &&
        (!Number.isInteger(reqFs?.globScanMaxDepth) ||
          depth > reqFs.globScanMaxDepth)) return false;
  }
  // Dropping a requested deny while granting anything it could
  // carve out widens the profile; retain every deny exactly.
  const reqDenies = (isPlainObject(reqFs) ? reqFs.entries ?? [] : [])
    .filter((e) => e.access === "deny");
  if (reqDenies.length > 0) {
    const grantEntries = isPlainObject(grantFs)
      ? grantFs.entries ?? [] : [];
    for (const deny of reqDenies) {
      if (!grantEntries.some((e) =>
        JSON.stringify(e) === JSON.stringify(deny))) return false;
    }
  }
  return true;
}
