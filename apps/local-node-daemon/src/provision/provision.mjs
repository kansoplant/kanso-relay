// Provision runner (plan v0.5 §7): machine setup only.
//
// Creates the protected state root and directories, verifies
// the helper digest pin by reading bytes (the helper is never
// executed — provision spawns nothing, so this module imports
// no child_process), and records credential references / DPAPI
// references only: env references record the variable name and
// presence, DPAPI references record presence by stat; plaintext
// is never read, resolved or written. The output is the
// non-runtime setup manifest (setup-spec.mjs); no runtime
// config, journal or anchor is created here.
//
// Idempotent and resumable: the manifest is rewritten atomically
// after every step, a partial failure leaves an incomplete
// manifest naming the failed step, and re-running completes the
// missing steps without creating a second session or journal.
// A changed spec against an existing manifest, a corrupt
// manifest, or an already-finalized/active binding (journal
// namespace or config manifest present) is refused, not merged.
//
// Protection: POSIX directories are created/tightened to 0700
// and verified. On Windows the ACL must be applied by an
// injected in-process protector (installer/runtime native
// binding); provision itself spawns nothing, so without one it
// records acl_declared_not_applied and stays incomplete rather
// than claiming a protected root it did not protect.
import { createHash } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { safeBlockerCode } from "../launcher/evidence.mjs";
import {
  SETUP_DIRECTORIES, SETUP_MANIFEST_NAME, buildSetupManifest,
  emptySteps, isSetupManifest, setupSpecDigest, validateSetupSpec,
} from "./setup-spec.mjs";
import { createPathGuard } from "../owned-runtime/path-guard.mjs";

const sha256OfFile = (path) => `sha256:${createHash("sha256")
  .update(fs.readFileSync(path)).digest("hex")}`;

function writeJsonAtomic(path, value, guard) {
  // Protected publication (finding 10): POSIX atomic+fsync,
  // Windows only through the qualified durability binding in
  // the guard. No best-effort namespace claim remains.
  guard.publishFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

function readManifest(root) {
  const path = join(root, SETUP_MANIFEST_NAME);
  if (!fs.existsSync(path)) return null;
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(path, "utf8")); } catch {
    return { corrupt: true };
  }
  return isSetupManifest(parsed) ? parsed : { corrupt: true };
}

function bindingAlreadyPresent(root) {
  const bindings = join(root, "bindings");
  if (fs.existsSync(bindings) && fs.readdirSync(bindings).length > 0) {
    return true;
  }
  return fs.existsSync(join(root, "config", "manifest.json"));
}

function ensureProtectedDir(path, platform) {
  // A pre-existing symlink/reparse alias is never tightened
  // in place or followed into a protected root.
  try {
    if (fs.lstatSync(path).isSymbolicLink()) {
      const e = new Error("reparse_point"); e.code = "reparse_point";
      throw e;
    }
  } catch (err) {
    if (err?.code === "reparse_point") throw err;
  }
  fs.mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = fs.statSync(path);
  if (!stat.isDirectory()) {
    const e = new Error("state_root_not_directory");
    e.code = "state_root_not_directory";
    throw e;
  }
  if (platform !== "win32" && (stat.mode & 0o077) !== 0) {
    fs.chmodSync(path, 0o700);
  }
}

/**
 * Describe one credential reference for the manifest without
 * resolving it: env references record name + presence (the
 * value is never read), DPAPI references record presence by
 * stat and a path hash (contents are never read).
 */
function describeReference(ref, env) {
  if (ref === null) return null;
  if (ref.kind === "env") {
    return Object.freeze({
      kind: "env", name: ref.name, present: Object.hasOwn(env, ref.name),
    });
  }
  let present = false;
  try { present = fs.statSync(ref.path).isFile(); } catch { present = false; }
  return Object.freeze({
    kind: "dpapi-file",
    pathHash: `sha256:${createHash("sha256").update(ref.path).digest("hex")}`,
    present,
  });
}

/**
 * Run provision for a setup spec (raw or validated). Returns
 * {complete, blockers, manifest, resumed}; never throws for
 * step failures — they land in the manifest and blocker list.
 * `protectPath(path, aclOwnerSid)` is the injected Windows ACL
 * applier; `beforeStep(step)` is a test seam for partial
 * failure. Exit-code mapping lives in the entrypoint.
 */
export function runProvision(rawSpec, {
  env = process.env, platform = process.platform,
  now = () => Date.now(), protectPath = null, beforeStep = null,
  inspector = null, durabilityBinding = null, guard = null,
} = {}) {
  const spec = validateSetupSpec(rawSpec);
  const effectiveGuard = guard ?? createPathGuard({
    platform, inspector,
    aclPolicy: spec.aclOwnerSid
      ? { ownerSid: spec.aclOwnerSid, allowSystem: false } : null,
    durability: durabilityBinding,
  });
  const specDigest = setupSpecDigest(spec);
  const root = spec.stateRoot;
  const blockers = [];

  const existing = fs.existsSync(root) ? readManifest(root) : null;
  if (existing?.corrupt) {
    return { complete: false, resumed: false, manifest: null,
      blockers: ["provision_manifest_corrupt"] };
  }
  if (existing && existing.specDigest !== specDigest) {
    return { complete: false, resumed: false, manifest: existing,
      blockers: ["provision_spec_changed"] };
  }
  if (fs.existsSync(root) && bindingAlreadyPresent(root)) {
    // Re-provision while a binding is finalized/active (or
    // ambiguous) is refused, not merged (plan §7).
    return { complete: false, resumed: false, manifest: existing,
      blockers: ["provision_binding_active"] };
  }

  const resumed = existing !== null;
  const createdAtMs = existing?.createdAtMs ?? now();
  const steps = { ...emptySteps(), ...(existing?.steps ?? {}) };
  let protection = existing?.protection ?? null;
  const persist = () => {
    const manifest = buildSetupManifest({
      spec, specDigest, steps, protection,
      createdAtMs, updatedAtMs: now(),
    });
    try {
      writeJsonAtomic(
        join(root, SETUP_MANIFEST_NAME), manifest, effectiveGuard);
    } catch (err) {
      // Without the qualified Windows binding the manifest
      // cannot be published protected; report incomplete with
      // the in-memory manifest instead of a plain write.
      const code = safeBlockerCode(err, "setup_manifest_unprotected");
      if (!blockers.includes(code)) blockers.push(code);
    }
    return manifest;
  };

  const runStep = (step, fn) => {
    try {
      beforeStep?.(step);
      const detail = fn() ?? {};
      steps[step] = { state: "done", ...detail };
    } catch (err) {
      const code = safeBlockerCode(err, `provision_${step}_failed`);
      steps[step] = { state: "failed", code };
      if (!blockers.includes(code)) blockers.push(code);
    }
    // Persist after every step once the root exists, so a kill
    // mid-provision leaves a resumable partial manifest.
    if (fs.existsSync(root) && fs.statSync(root).isDirectory()) persist();
  };

  runStep("state_root", () => {
    ensureProtectedDir(root, platform);
    if (platform === "win32") {
      if (protectPath) {
        protectPath(root, spec.aclOwnerSid);
        if (inspector && spec.aclOwnerSid) {
          // Applied is not verified: the native inspector must
          // prove protected DACL + exact owner + no reparse.
          effectiveGuard.assertProtected(root, "directory");
          protection = { mode: "acl_applied_verified",
            aclOwnerSid: spec.aclOwnerSid };
        } else {
          protection = { mode: "acl_applied_unverified",
            aclOwnerSid: spec.aclOwnerSid };
        }
      } else {
        protection = {
          mode: "acl_declared_not_applied", aclOwnerSid: spec.aclOwnerSid,
        };
      }
    } else {
      protection = { mode: "posix_0700", aclOwnerSid: spec.aclOwnerSid };
    }
    return {};
  });
  if (protection?.mode === "acl_declared_not_applied" ||
      protection?.mode === "acl_applied_unverified") {
    const code = protection.mode === "acl_declared_not_applied"
      ? "state_root_acl_not_applied" : "state_root_acl_unverified";
    steps.state_root = { state: "failed", code };
    blockers.push(code);
    if (fs.existsSync(root)) persist();
  }

  runStep("directories", () => {
    for (const dir of SETUP_DIRECTORIES) {
      ensureProtectedDir(join(root, dir), platform);
      if (platform === "win32" && protectPath) {
        protectPath(join(root, dir), spec.aclOwnerSid);
        if (inspector && spec.aclOwnerSid) {
          effectiveGuard.assertProtected(join(root, dir), "directory");
        }
      }
    }
    return { directories: [...SETUP_DIRECTORIES] };
  });

  runStep("helper_pin", () => {
    // Digest pin only: read and hash the bytes, never execute.
    let observed = null;
    try { observed = sha256OfFile(spec.helper.path); } catch { observed = null; }
    if (observed === null) {
      const e = new Error("helper_missing"); e.code = "helper_missing";
      throw e;
    }
    if (observed !== spec.helper.sha256) {
      const e = new Error("helper_hash_mismatch");
      e.code = "helper_hash_mismatch";
      throw e;
    }
    return { sha256Observed: observed, matches: true };
  });

  runStep("credential_references", () => ({
    agentTokenRef: describeReference(spec.credentials.agentTokenRef, env),
    nodeTokenRef: describeReference(spec.credentials.nodeTokenRef, env),
    poolCredentialRef: describeReference(
      spec.credentials.poolCredentialRef, env),
  }));

  const rootIsDir = fs.existsSync(root) && fs.statSync(root).isDirectory();
  const manifest = rootIsDir ? persist() : null;
  return {
    complete: manifest?.complete === true && blockers.length === 0,
    blockers: [...new Set(blockers)],
    manifest,
    resumed,
  };
}
