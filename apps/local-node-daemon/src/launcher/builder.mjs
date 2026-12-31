// Single production dependency builder (launcher plan v3
// point 3): the one place that turns validated config into the
// composition dependencies — native transport from the pinned
// helper, external Pool observe client, Windows durability
// binding, registration cache, credentials by reference. `run`
// and `preflight` share this builder; they differ only in
// capability: "run" receives the full composition dependencies,
// "observe" receives a capability-limited client exposing only
// health/mailbox-fence/outstanding-check, so no claim, submit,
// ACK, fence, CAS or recovery port exists in preflight by
// construction.
//
// The builder never makes a network call and never mutates
// anything. Problems are collected as blocker reason codes (the
// run path refuses on the first; preflight reports them all);
// nothing is substituted — no in-memory Pool, no synthetic
// native transport, no template values.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { createRequire } from "node:module";
import { HelperNativeTransport } from "../codex-seam/helper-transport.mjs";
import {
  createHelperDurabilityBinding,
} from "../durability/helper-primitives.mjs";
import { RelayClient } from "../relay/client.mjs";
import { HELPER_ABI_VERSION } from "./config-schema.mjs";
import { resolveCredentialRef } from "./credential-ref.mjs";
import { PoolObserveClient } from "./pool-observe-client.mjs";
import { loadRegistrationCache } from "./registration-loader.mjs";
import { hashOfJson } from "./evidence.mjs";

const require = createRequire(import.meta.url);
const WINDOWS_ABSOLUTE = /^([A-Za-z]:[\\/]|\\\\)/;

function resolveConfigPath(configDir, value) {
  return isAbsolute(value) || WINDOWS_ABSOLUTE.test(value)
    ? value : resolve(configDir, value);
}

function helperFileDigest(path) {
  try {
    return `sha256:${createHash("sha256")
      .update(readFileSync(path)).digest("hex")}`;
  } catch {
    return null;
  }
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

export function buildProductionDependencies({
  cfg, configPath, capability = "run", env = process.env,
  fetchImpl, now = () => Date.now(), overrides = {},
} = {}) {
  const blockers = [];
  const composition = cfg?.composition ?? null;
  const launcher = composition?.launcher ?? null;
  if (!composition || !launcher) {
    return {
      blockers: ["launcher_config_missing"],
      dependencies: null, observeClient: null, registration: null,
      nativeTransport: null, poolClient: null, env: { ...env },
      secretValues: [], helperSummary: null,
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

  let registration = null;
  try {
    registration = loadRegistrationCache(
      resolveConfigPath(configDir, composition.registrationPath), expected);
  } catch (err) {
    blockers.push(err?.code ?? "composition_registration_unreadable");
  }

  // Credentials by reference; values go only into the env map the
  // RelayClient reads and the redaction guard's deny-list.
  const resolvedEnv = { ...env };
  const secretValues = [];
  const resolveRef = overrides.resolveCredential ??
    ((ref) => resolveCredentialRef(ref, {
      env, readDpapiFile: overrides.readDpapiFile,
    }));
  for (const [ref, envName] of [
    [launcher.credentials.agentTokenRef, cfg.agentTokenEnv],
    [launcher.credentials.nodeTokenRef, cfg.nodeTokenEnv],
  ]) {
    try {
      const value = resolveRef(ref);
      resolvedEnv[envName] = value;
      secretValues.push(value);
    } catch {
      blockers.push("credential_reference_unresolved");
    }
  }

  // Native transport from the qualified, hash-pinned helper.
  const helperPath = resolveConfigPath(configDir, launcher.helper.path);
  const observedDigest = helperFileDigest(helperPath);
  if (observedDigest === null) blockers.push("helper_missing");
  else if (observedDigest !== launcher.helper.sha256) {
    blockers.push("helper_hash_mismatch");
  }
  if (!launcher.helper.qualified) blockers.push("native_unqualified");
  if (launcher.helper.abiVersion !== HELPER_ABI_VERSION) {
    blockers.push("helper_abi_unsupported");
  }
  const nativeFactory = overrides.nativeTransportFactory ??
    ((opts) => new HelperNativeTransport(opts));
  let nativeTransport = null;
  try {
    nativeTransport = nativeFactory({
      helperPath,
      codexHome: launcher.helper.codexHome,
      workspaceCwd: composition.localConfig.workspaceCwd,
      rolloutPath: launcher.helper.rolloutPath,
      homeIdentity: expected.homeIdentity,
      pid: launcher.helper.pid,
      expectedProcess: launcher.helper.expectedProcess,
      qualified: launcher.helper.qualified &&
        launcher.helper.abiVersion === HELPER_ABI_VERSION,
      helperSha256: launcher.helper.sha256,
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
  });

  // External Pool authority, observe-only wire client.
  const poolFactory = overrides.poolClientFactory ??
    ((opts) => new PoolObserveClient(opts));
  const poolClient = poolFactory({
    endpoint: launcher.pool.endpoint,
    credentialRef: launcher.pool.credentialRef,
    timeoutMs: launcher.pool.timeoutMs,
    maxObservationAgeMs: launcher.pool.maxObservationAgeMs,
    expected: {
      registrationId: expected.registrationId,
      recipientId: expected.recipientId,
      generation: expected.generation,
      homeIdentity: expected.homeIdentity,
    },
    fetchImpl, env: resolvedEnv, now,
    readDpapiFile: overrides.readDpapiFile,
    resolveCredential: overrides.resolveCredential,
  });

  // Windows durability binding from the same pinned helper.
  const platform = overrides.platform ?? process.platform;
  let durabilityBinding;
  if (launcher.durability.required && platform !== "win32") {
    blockers.push("durability_platform_mismatch");
  } else if (platform === "win32") {
    const aclPolicy = composition.durability?.aclOwnerSid
      ? {
          ownerSid: composition.durability.aclOwnerSid,
          allowSystem: composition.durability.aclAllowSystem,
        }
      : null;
    if (!aclPolicy) {
      blockers.push("durability_unavailable");
    } else {
      const durabilityFactory = overrides.durabilityBindingFactory ??
        ((opts) => createHelperDurabilityBinding({
          WindowsDurabilityBinding: require(
            "../../../../packages/local-daemon/dist/durability-windows.js",
          ).WindowsDurabilityBinding,
          ...opts,
        }));
      durabilityBinding = durabilityFactory({
        helperPath,
        qualified: launcher.helper.qualified,
        helperSha256: launcher.helper.sha256,
        aclPolicy,
      }) ?? undefined;
      if (!durabilityBinding &&
          !blockers.some((b) => b.startsWith("helper_") ||
            b === "native_unqualified")) {
        blockers.push("durability_unavailable");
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
    configHash: hashOfJson(cfg),
    dependencies: null,
    observeClient: null,
  };
  if (capability === "observe") {
    // No composition, no claim-capable client: only the three
    // observation ports, and only when credentials resolved.
    built.observeClient = blockers.includes("credential_reference_unresolved")
      ? null
      : observeOnlyClient(new RelayClient(cfg, {
          env: resolvedEnv, ...(fetchImpl ? { fetchImpl } : {}),
        }));
  } else {
    built.dependencies = {
      nativeTransport: nativeTransport ?? undefined,
      poolAuthority: poolClient,
      durabilityBinding,
      now,
    };
  }
  return built;
}
