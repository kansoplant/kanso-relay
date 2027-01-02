// Windows production bootstrap: resolve the qualified native
// boundary (handle inspector + protected-create/durability
// binding) from config pins + the pinned helper artifact, so
// the production entrypoint never depends on injected deps
// (empty ownedDeps/provisionDeps/statusDeps on Windows used
// to fail every protected path before it started).
//
// Qualification mirrors the launcher builder exactly, in the
// same order: the operator pin must record qualified:true,
// the helper bytes must hash to the pinned SHA-256 (unpinned
// bytes are never executed), the pinned helper's observed
// `describe` must match the required capability field by
// field, and an ACL policy must be declared. Only then are
// HelperWindowsPrimitives + the packages/local-daemon
// WindowsDurabilityBinding constructed (through the builder's
// buildWindowsDurability, the same factory `run`/`preflight`
// use). Any missing piece is a stable blocker code and no
// boundary is returned — fail closed, nothing substituted.
//
// Mechanics resolve from the helper pin; the namespace claim
// resolves only from the separate Gate 3 pin
// (helper.namespaceQualified, set after qualification on the
// exact machine scope). Without it the binding reports
// namespacePersistence "unqualified" and the path guard stays
// unclaimable (windows_durability_unqualified) exactly as
// before; provision/protected creation and handle inspection
// still work.
//
// Injected deps remain the test/Gate-3-artifact seam: when a
// caller already supplies guard/inspector/durabilityBinding
// (or a whole createRuntime), resolution is skipped and the
// injected boundary is used as-is. `overrides` is the same
// launcherOverrides seam the builder accepts
// ({platform, describeHelper, durabilityBindingFactory,
// helperDescribeTimeoutMs}); production passes none.
import { isAbsolute } from "node:path";
import {
  buildProductionDependencies, buildWindowsDurability,
  helperArtifactDigest, inspectorFromBinding,
} from "./builder.mjs";
import { HELPER_ABI_VERSION } from "./config-schema.mjs";
import { observeHelperDescribe } from "./helper-describe.mjs";

const WINDOWS_ABSOLUTE = /^([A-Za-z]:[\\/]|\\\\)/;
const isAbsoluteAny = (p) => typeof p === "string" &&
  (isAbsolute(p) || WINDOWS_ABSOLUTE.test(p));

const hasBoundary = (deps) => Boolean(
  deps.guard || deps.inspector || deps.durabilityBinding ||
  deps.durability || deps.createRuntime);

function aclFromOwned(cfg, deps) {
  if (deps.aclPolicy) return deps.aclPolicy;
  const durability = cfg?.ownedRuntime?.durability;
  return durability
    ? { ownerSid: durability.aclOwnerSid,
        allowSystem: durability.aclAllowSystem }
    : null;
}

/**
 * Resolve {inspector, aclPolicy, durabilityBinding, platform}
 * from a helper pin {path, sha256, qualified}, an ACL policy
 * and the Codex home the describe spawn is pinned to.
 * Returns {ok, blockers, deps}; on any blocker deps carries
 * only the platform, so callers keep failing closed through
 * their existing guard instead of half a boundary.
 */
export function resolveWindowsNativeDeps({
  helper = null, aclPolicy = null, codexHome = null,
  platform = process.platform, env = process.env, overrides = {},
} = {}) {
  if (platform !== "win32") {
    return { ok: true, blockers: [], deps: { platform } };
  }
  const blockers = [];
  if (helper?.qualified !== true || !isAbsoluteAny(helper?.path) ||
      typeof helper?.sha256 !== "string") {
    blockers.push("native_unqualified");
  }
  if (!aclPolicy || typeof aclPolicy.ownerSid !== "string" ||
      !aclPolicy.ownerSid ||
      typeof aclPolicy.allowSystem !== "boolean") {
    blockers.push("durability_unavailable");
  }
  if (!isAbsoluteAny(codexHome)) blockers.push("helper_home_missing");
  if (blockers.length > 0) {
    return { ok: false, blockers, deps: { platform } };
  }
  // Digest first: unpinned bytes are never executed, exactly
  // as in the builder.
  const observedDigest = helperArtifactDigest(helper.path);
  if (observedDigest === null) {
    return { ok: false, blockers: ["helper_missing"],
      deps: { platform } };
  }
  if (observedDigest !== helper.sha256) {
    return { ok: false, blockers: ["helper_hash_mismatch"],
      deps: { platform } };
  }
  const observed = observeHelperDescribe({
    helperPath: helper.path,
    codexHome,
    platform,
    configAbiVersion: HELPER_ABI_VERSION,
    env,
    timeoutMs: overrides.helperDescribeTimeoutMs,
    runDescribe: overrides.describeHelper ?? null,
  });
  if (observed.blocker !== null || !observed.describe) {
    return {
      ok: false,
      blockers: [observed.blocker ?? "helper_describe_unavailable"],
      deps: { platform },
    };
  }
  const factory = overrides.durabilityBindingFactory ??
    buildWindowsDurability;
  let binding = null;
  let inspector = null;
  try {
    const made = factory({
      helperPath: helper.path,
      qualified: true,
      helperSha256: helper.sha256,
      aclPolicy,
      namespaceQualified: helper.namespaceQualified === true,
    });
    binding = made?.binding ?? made ?? null;
    inspector = made?.inspector ?? binding?.inspector ??
      inspectorFromBinding(binding);
  } catch {
    binding = null;
    inspector = null;
  }
  // Protected creation is part of the boundary, not an extra:
  // a binding without provisionProtectedPath (or without the
  // linked native capabilities) would leave provision and
  // every protected dir creation failing after bootstrap
  // claimed success, so it refuses here instead.
  const capabilities = (() => {
    try { return binding?.capabilities?.() ?? null; }
    catch { return null; }
  })();
  if (!binding || !inspector ||
      typeof inspector.inspect !== "function" ||
      typeof binding.provisionProtectedPath !== "function" ||
      capabilities?.nativeAvailable !== true ||
      capabilities?.handleBasedInspector !== true ||
      capabilities?.atomicProtectedCreation !== true) {
    return { ok: false, blockers: ["durability_unavailable"],
      deps: { platform } };
  }
  return {
    ok: true,
    blockers: [],
    deps: {
      platform, inspector, aclPolicy, durabilityBinding: binding,
    },
  };
}

function resolveOwnedPins({ cfg, deps, env, overrides, platform }) {
  const owned = cfg?.ownedRuntime ?? null;
  if (!owned) {
    return { ok: false, blockers: ["native_unqualified"],
      deps: { platform } };
  }
  return resolveWindowsNativeDeps({
    helper: owned.helper ?? null,
    aclPolicy: aclFromOwned(cfg, deps),
    codexHome: owned.codexHome,
    platform, env, overrides,
  });
}

/**
 * Entrypoint owned run/run-once deps: injected boundary wins,
 * POSIX needs none, Windows resolves from the ownedRuntime
 * helper/durability pins. Blockers mean the caller holds
 * before staging — no launch, no claim, no network.
 */
export function bootstrapOwnedDeps({
  cfg, deps = {}, env = process.env, overrides = {},
} = {}) {
  const platform = deps.platform ?? overrides.platform ??
    process.platform;
  if (platform !== "win32" || hasBoundary(deps)) {
    return { deps, blockers: [] };
  }
  const resolved = resolveOwnedPins(
    { cfg, deps, env, overrides, platform });
  return {
    deps: { ...deps, ...resolved.deps },
    blockers: resolved.blockers,
  };
}

/**
 * Entrypoint status deps: injected boundary wins; otherwise
 * the composition.launcher builder (existing behaviour) and
 * then the ownedRuntime pins, whichever yields a boundary.
 * Status never holds on bootstrap failure — it reports
 * degraded with the blocker codes named.
 */
export function bootstrapStatusDeps({
  cfg, configPath, deps = {}, env = process.env, fetchImpl,
  overrides = {},
} = {}) {
  const platform = deps.platform ?? overrides.platform ??
    process.platform;
  if (platform !== "win32" || hasBoundary(deps)) {
    return { deps, blockers: [] };
  }
  if (cfg?.composition?.launcher) {
    // Real native inspector/ACL from the production builder,
    // so Windows status verifies instead of degrading by
    // default; observe capability makes no network call. An
    // inspector alone still serves the read-only journal
    // scan; the guard degrades honestly without durability.
    try {
      const built = buildProductionDependencies({
        cfg, configPath, capability: "observe", env, fetchImpl,
        overrides: { ...overrides, platform },
      });
      if (built.inspector) {
        return {
          deps: {
            ...deps, platform,
            inspector: built.inspector,
            aclPolicy: built.aclPolicy ?? deps.aclPolicy,
            durabilityBinding: built.durabilityBinding ??
              deps.durabilityBinding,
          },
          blockers: [],
        };
      }
    } catch { /* fall through to the owned pins */ }
  }
  if (cfg?.ownedRuntime) {
    const resolved = resolveOwnedPins(
      { cfg, deps, env, overrides, platform });
    if (resolved.ok) {
      return { deps: { ...deps, ...resolved.deps }, blockers: [] };
    }
    // Owned-pin failures name their codes in status; launcher
    // builder blockers stay preflight's, not status's.
    return { deps: { ...deps, platform },
      blockers: resolved.blockers };
  }
  return { deps: { ...deps, platform }, blockers: [] };
}

/**
 * Provision deps from a validated setup spec: the spec's
 * helper pin (path/sha256/qualified/codexHome) + ACL owner.
 * A legacy spec without qualified/codexHome fails closed
 * (native_unqualified / helper_home_missing) instead of
 * creating anything unprotected.
 */
export function bootstrapProvisionDeps({
  spec, deps = {}, env = process.env, overrides = {},
} = {}) {
  const platform = deps.platform ?? overrides.platform ??
    process.platform;
  if (platform !== "win32" || hasBoundary(deps)) {
    return { deps, blockers: [] };
  }
  const resolved = resolveWindowsNativeDeps({
    helper: spec?.helper ?? null,
    aclPolicy: deps.aclPolicy ?? (spec?.aclOwnerSid
      ? { ownerSid: spec.aclOwnerSid, allowSystem: false }
      : null),
    codexHome: spec?.helper?.codexHome ?? null,
    platform, env, overrides,
  });
  return {
    deps: { ...deps, ...resolved.deps },
    blockers: resolved.blockers,
  };
}
