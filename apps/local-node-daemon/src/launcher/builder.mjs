// Single production dependency builder (launcher plan v3
// point 3): the one place that turns validated config into the
// composition dependencies — native transport from the pinned
// helper, external Pool observe client, Windows durability
// binding AND its native handle inspector, registration cache,
// credentials by reference. `run` and `preflight` share this
// builder; they differ only in capability: "run" receives the
// full composition dependencies, "observe" receives a
// capability-limited client exposing only
// health/mailbox-fence/outstanding-check, so no claim, submit,
// ACK, fence, CAS or recovery port exists in preflight by
// construction. The inspector built here is the one journal
// open/preflight must use on Windows — never the unlinked
// defaultInspector() placeholder.
//
// The builder never makes a network call. Problems are blocker
// codes (run refuses on the first; preflight reports them all);
// nothing is substituted. No factory/require failure escapes as
// a throw: each becomes a stable blocker.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { createRequire } from "node:module";
import { HelperNativeTransport } from "../codex-seam/helper-transport.mjs";
import {
  HelperWindowsPrimitives,
} from "../durability/helper-primitives.mjs";
import { RelayClient } from "../relay/client.mjs";
import { HELPER_ABI_VERSION } from "./config-schema.mjs";
import { observeHelperDescribe } from "./helper-describe.mjs";
import { resolveCredentialRef } from "./credential-ref.mjs";
import { PoolObserveClient } from "./pool-observe-client.mjs";
import { loadRegistrationCache } from "./registration-loader.mjs";
import { hashOfJson, safeBlockerCode } from "./evidence.mjs";

const require = createRequire(import.meta.url);
const WINDOWS_ABSOLUTE = /^([A-Za-z]:[\\/]|\\\\)/;

function resolveConfigPath(configDir, value) {
  return isAbsolute(value) || WINDOWS_ABSOLUTE.test(value)
    ? value : resolve(configDir, value);
}

export function helperArtifactDigest(path) {
  try {
    return `sha256:${createHash("sha256")
      .update(readFileSync(path)).digest("hex")}`;
  } catch {
    return null;
  }
}

function samePath(a, b, platform) {
  const norm = (p) => {
    const out = resolve(p).replace(/[\\/]+$/, "");
    return platform === "win32" ? out.toLowerCase() : out;
  };
  return norm(a) === norm(b);
}

/**
 * Capability-limited observation client for preflight: exactly
 * three read/disclosed-write ports, frozen. There is no claim,
 * renew, ack, defer, confirm, fence-acquire or recovery method
 * to call, whatever the underlying client could do.
 */
export function observeOnlyClient(client) {
  return Object.freeze({
    health: () => client.health(),
    mailboxFence: () => client.mailboxFence(),
    outstandingCheck: (body) => client.outstandingCheck(body),
  });
}

/**
 * Read-only PathInspector over a durability binding that only
 * exposes inspectPath: kind is discovered from the binding's own
 * kind-mismatch refusal, missing paths return missing facts, and
 * every policy refusal (ACL/reparse/ADS/hardlink) propagates as
 * its coded error. Used only when no primitives-level inspector
 * is available (injected bindings); production uses the native
 * handle inspector directly.
 */
export function inspectorFromBinding(binding) {
  if (!binding?.inspectPath) return null;
  return Object.freeze({
    inspect(targetPath) {
      try {
        return binding.inspectPath(targetPath, "file");
      } catch (err) {
        if (err?.code === "path_kind_mismatch") {
          return binding.inspectPath(targetPath, "directory");
        }
        if (err?.code === "path_missing") {
          return {
            exists: false, kind: "missing", isReparse: false,
            reparseTag: 0, hardLinkCount: 0, identity: "",
            acl: null, mode: null,
            alternateDataStreams: [], finalPath: null,
          };
        }
        throw err;
      }
    },
  });
}

export function buildWindowsDurability({ helperPath, qualified, helperSha256, aclPolicy }) {
  if (!qualified) return null;
  const { WindowsDurabilityBinding } = require(
    "../../../../packages/local-daemon/dist/durability-windows.js");
  const primitives = new HelperWindowsPrimitives({
    helperPath, qualified, helperSha256, aclPolicy,
  });
  if (!primitives.available) return null;
  return {
    binding: new WindowsDurabilityBinding(primitives, aclPolicy),
    // The actual native read-only handle inspector: facts only,
    // policy stays with guardPath/ACL evaluation.
    inspector: Object.freeze({
      inspect: (p) => primitives.inspectByHandle(p),
    }),
  };
}

export function buildProductionDependencies({
  cfg, configPath, capability = "run", env = process.env,
  fetchImpl, now = () => Date.now(), overrides = {},
} = {}) {
  const blockers = [];
  const composition = cfg?.composition ?? null;
  const launcher = composition?.launcher ?? null;
  const platform = overrides.platform ?? process.platform;
  if (!composition || !launcher) {
    return {
      blockers: ["launcher_config_missing"],
      dependencies: null, observeClient: null, registration: null,
      nativeTransport: null, poolClient: null, env: { ...env },
      secretValues: [], helperSummary: null, platform,
      durabilityBinding: null, inspector: null, aclPolicy: null,
      configHash: cfg ? hashOfJson(cfg) : null,
    };
  }
  const configDir = dirname(resolve(configPath));
  const expected = composition.expectedBinding;

  // Session binding: a changed binding (retired predecessor,
  // successor not approved) blocks every live step. No
  // inheritance, no silent rebind — fixtures only until the
  // Owner approves a successor binding separately.
  if (launcher.binding.status === "binding_changed" ||
      (launcher.binding.predecessorRegistrationId !== null &&
       launcher.binding.predecessorRegistrationId ===
         expected.registrationId)) {
    blockers.push("binding_changed");
  }

  // The helper's codex home and the local config's home real path
  // are two declarations of one home; disagreement blocks before
  // any observation can certify the wrong home's env/process.
  if (!samePath(launcher.helper.codexHome,
      composition.localConfig.homeRealPath, platform)) {
    blockers.push("helper_home_mismatch");
  }

  let registration = null;
  try {
    registration = loadRegistrationCache(
      resolveConfigPath(configDir, composition.registrationPath), expected,
      { parseRegistration: overrides.parseRegistration ?? null });
  } catch (err) {
    blockers.push(safeBlockerCode(
      err, "composition_registration_unreadable"));
  }
  if (registration) {
    if (registration.enabled !== true) {
      blockers.push("registration_disabled");
    }
    // Observe-only Pool client can only certify a check-mode,
    // externally-owned lease; anything else needs an owner this
    // daemon deliberately is not.
    const req = registration.poolLeaseRequirement;
    if (req.mode !== "check" || req.ownership !== "external_owned") {
      blockers.push("registration_pool_requirement_mismatch");
    }
  }

  // Credentials by reference, all resolved up front through the
  // recording resolver: agent/node values go into the env map
  // RelayClient reads; every value (Pool included, even when
  // Pool construction/observe never runs) and any DPAPI path
  // joins the redaction deny-list. Pool value goes nowhere else.
  const resolvedEnv = { ...env };
  const secretValues = [];
  const baseResolve = overrides.resolveCredential ?? ((ref) =>
    resolveCredentialRef(ref, {
      env, readDpapiFile: overrides.readDpapiFile }));
  const resolveRef = (ref) => {
    if (ref?.kind === "dpapi-file") secretValues.push(ref.path);
    const value = baseResolve(ref);
    secretValues.push(value);
    return value;
  };
  for (const [ref, envName] of [
    [launcher.credentials.agentTokenRef, cfg.agentTokenEnv],
    [launcher.credentials.nodeTokenRef, cfg.nodeTokenEnv],
    [launcher.pool.credentialRef, null],
  ]) {
    try {
      const value = resolveRef(ref);
      if (envName !== null) resolvedEnv[envName] = value;
    } catch { blockers.push("credential_reference_unresolved"); }
  }

  // Native transport: digest match FIRST (unpinned bytes are
  // never executed), then bounded describe, then qualification.
  // Config abiVersion/qualified alone qualify nothing.
  const helperPath = resolveConfigPath(configDir, launcher.helper.path);
  const observedDigest = helperArtifactDigest(helperPath);
  const digestMatches = observedDigest === launcher.helper.sha256;
  if (observedDigest === null) blockers.push("helper_missing");
  else if (!digestMatches) blockers.push("helper_hash_mismatch");
  if (!launcher.helper.qualified) blockers.push("native_unqualified");
  if (launcher.helper.abiVersion !== HELPER_ABI_VERSION) {
    blockers.push("helper_abi_unsupported");
  }
  // Disabled/non-single_route makes no helper call at all.
  const live = cfg.enabled && cfg.mode === "single_route";
  let observedDescribe = null;
  let describeBlocker = null;
  if (digestMatches && live) {
    const observed = observeHelperDescribe({
      helperPath,
      codexHome: launcher.helper.codexHome,
      platform,
      configAbiVersion: launcher.helper.abiVersion,
      env,
      timeoutMs: overrides.helperDescribeTimeoutMs,
      runDescribe: overrides.describeHelper ?? null,
    });
    describeBlocker = observed.blocker;
    if (describeBlocker === null) observedDescribe = observed.describe;
    else if (!blockers.includes(describeBlocker)) {
      blockers.push(describeBlocker);
    }
  }
  const helperQualified = launcher.helper.qualified && digestMatches &&
    observedDescribe !== null;
  const nativeFactory = overrides.nativeTransportFactory ??
    ((opts) => new HelperNativeTransport(opts));
  let nativeTransport = null;
  try {
    nativeTransport = nativeFactory({
      helperPath,
      codexHome: launcher.helper.codexHome,
      codexExecutable: resolveConfigPath(
        configDir, launcher.helper.codexExecutable),
      workspaceCwd: composition.localConfig.workspaceCwd,
      rolloutPath: launcher.helper.rolloutPath,
      homeIdentity: expected.homeIdentity,
      pid: launcher.helper.pid,
      expectedProcess: launcher.helper.expectedProcess,
      qualified: helperQualified,
      helperSha256: launcher.helper.sha256,
      observedDescribe,
      now,
    });
  } catch {
    blockers.push("native_unavailable");
  }
  const helperSummary = Object.freeze({
    sha256Pinned: launcher.helper.sha256,
    sha256Observed: observedDigest,
    abiVersion: launcher.helper.abiVersion,
    qualified: launcher.helper.qualified,
    available: nativeTransport?.available === true,
    describeObserved: observedDescribe !== null,
    protocol: observedDescribe?.protocol ?? null,
    abiVersionObserved: observedDescribe?.abiVersion ?? null,
    upstreamRevision: observedDescribe?.revision ?? null,
    nativeLinked: observedDescribe?.nativeLinked ?? null,
    relaycastBuildDependency:
      observedDescribe?.relaycastBuildDependency ?? null,
    relaycastClientInstantiated:
      observedDescribe?.relaycastClientInstantiated ?? null,
    platform: observedDescribe?.platform ?? null,
  });

  // External Pool authority, observe-only wire client.
  const poolFactory = overrides.poolClientFactory ??
    ((opts) => new PoolObserveClient(opts));
  let poolClient = null;
  try {
    poolClient = poolFactory({
      endpoint: launcher.pool.endpoint,
      credentialRef: launcher.pool.credentialRef,
      timeoutMs: launcher.pool.timeoutMs,
      maxObservationAgeMs: launcher.pool.maxObservationAgeMs,
      expected: {
        registrationId: expected.registrationId,
        recipientId: expected.recipientId,
        generation: expected.generation,
        sessionGeneration: composition.expectedSessionGeneration,
        homeIdentity: expected.homeIdentity,
      },
      fetchImpl, env: resolvedEnv, now,
      readDpapiFile: overrides.readDpapiFile,
      resolveCredential: resolveRef,
    });
  } catch {
    blockers.push("pool_unavailable");
  }

  // Windows durability binding + native inspector from the same
  // pinned helper. A factory may return the binding alone, or
  // {binding, inspector}; the inspector is what journal
  // open/preflight guard paths with on Windows.
  let durabilityBinding = null;
  let inspector = null;
  const aclPolicy = composition.durability?.aclOwnerSid
    ? {
        ownerSid: composition.durability.aclOwnerSid,
        allowSystem: composition.durability.aclAllowSystem,
      }
    : null;
  if (launcher.durability.required && platform !== "win32") {
    blockers.push("durability_platform_mismatch");
  } else if (platform === "win32") {
    if (!aclPolicy) {
      blockers.push("durability_unavailable");
    } else {
      const durabilityFactory = overrides.durabilityBindingFactory ??
        buildWindowsDurability;
      try {
        const made = durabilityFactory({
          helperPath,
          qualified: helperQualified,
          helperSha256: launcher.helper.sha256,
          aclPolicy,
        });
        durabilityBinding = made?.binding ?? made ?? null;
        inspector = made?.inspector ?? durabilityBinding?.inspector ??
          inspectorFromBinding(durabilityBinding);
      } catch {
        durabilityBinding = null;
        inspector = null;
        blockers.push("durability_unavailable");
      }
      if (!durabilityBinding || !inspector) {
        durabilityBinding = durabilityBinding ?? null;
        if (!blockers.includes("durability_unavailable") &&
            !blockers.some((b) => b.startsWith("helper_") ||
              b === "native_unqualified")) {
          blockers.push("durability_unavailable");
        }
      }
    }
  }

  const built = {
    blockers,
    registration,
    nativeTransport,
    poolClient,
    env: resolvedEnv,
    secretValues,
    helperSummary,
    platform,
    durabilityBinding,
    inspector,
    aclPolicy,
    configHash: hashOfJson(cfg),
    dependencies: null,
    observeClient: null,
  };
  if (capability === "observe") {
    // No composition, no claim-capable client: only the three
    // observation ports, and only when credentials resolved.
    if (!blockers.includes("credential_reference_unresolved")) {
      try {
        built.observeClient = observeOnlyClient(new RelayClient(cfg, {
          env: resolvedEnv, ...(fetchImpl ? { fetchImpl } : {}),
        }));
      } catch {
        blockers.push("relay_client_unavailable");
      }
    }
  } else {
    built.dependencies = {
      nativeTransport: nativeTransport ?? undefined,
      poolAuthority: poolClient,
      durabilityBinding: durabilityBinding ?? undefined,
      inspector: inspector ?? undefined,
      durabilityGuard: platform === "win32" && aclPolicy
        ? { platform: "windows", aclPolicy } : undefined,
      now,
    };
  }
  return built;
}
