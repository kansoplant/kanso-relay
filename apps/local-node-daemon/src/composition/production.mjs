// Production composition factory (AC-03): the explicit dependency
// boundary between the versioned config file and DaemonComposition.
// The entrypoint calls this for single_route `run`/`run-once`; there
// is no other production path that builds a handler, and no handler
// exists without it.
//
// Production defaults fail closed, in pre-claim order:
//   - no `composition` object in config -> composition_config_missing
//   - registration file unreadable/invalid, or disagreeing with the
//     operator-pinned expected binding -> held before journal open
//   - no qualified native transport linked (Gate 1 default) ->
//     native_unavailable at readiness, before claim
//   - no external Pool authority linked -> pool_unavailable at
//     readiness, before claim; the in-memory reference Pool is
//     rejected by wiring and never substituted
//   - journal/anchor missing -> held at open, never provisioned
//     unless config explicitly says provisionNewJournal
//   - Windows durability without native primitives ->
//     native_unavailable inside Journal.open
//
// `dependencies` is the dependency-injection seam for tests and for
// the future Gate 3 native/Pool artifacts: { nativeTransport,
// poolAuthority, durabilityBinding, now, setTimer, clearTimer }.
// Injecting a dependency never widens config: kinds declared in
// config stay external/unavailable, and every injected port is
// surface/provenance-checked by wiring/the adapter.
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { createComposition } from "./composition.mjs";
import { Reason } from "./disposition.mjs";
import {
  ClaimGatekeeper, gatekeeperStatePath,
} from "../relay/gatekeeper.mjs";

function fail(code) { const e = new Error(code); e.code = code; throw e; }

function resolvePath(configDir, value) {
  return isAbsolute(value) ? value : resolve(configDir, value);
}

/**
 * The registration file must name exactly the operator-pinned
 * expected binding; any drift refuses before the journal is opened
 * (and therefore before any claim), never a silent rebind.
 */
export function assertRegistrationMatchesExpected(registration, expected) {
  const checks = [
    [registration?.registrationId, expected.registrationId],
    [registration?.recipientId, expected.recipientId],
    [registration?.registrationGeneration, expected.generation],
    [registration?.homeIdentityLocal, expected.homeIdentity],
    [registration?.providerThreadRef, expected.threadId],
  ];
  if (checks.some(([actual, pinned]) => actual !== pinned)) {
    fail(Reason.EXPECTED_BINDING_MISMATCH);
  }
}

function loadRegistration(configDir, composition) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(
      resolvePath(configDir, composition.registrationPath), "utf8"));
  } catch {
    fail("composition_registration_unreadable");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("composition_registration_unreadable");
  }
  assertRegistrationMatchesExpected(raw, composition.expectedBinding);
  return raw;
}

/**
 * Build the single_route handler from validated config.
 * `configPath` anchors relative composition paths; `client` is the
 * mode-allowlisted RelayClient. Throws with a reason `code` when
 * the boundary itself is unusable; runtime port absence (native,
 * Pool, journal) is reported by the composition's runOnce/health
 * as held, still before claim.
 */
export function createProductionComposition({
  cfg, client, configPath, dependencies = {},
}) {
  const composition = cfg?.composition ?? null;
  if (!composition) fail(Reason.COMPOSITION_CONFIG_MISSING);
  const configDir = dirname(resolve(configPath));
  const registration = loadRegistration(configDir, composition);
  const durabilityGuard = composition.durability?.aclOwnerSid
    ? {
        platform: process.platform === "win32" ? "windows" : "posix",
        aclPolicy: {
          ownerSid: composition.durability.aclOwnerSid,
          allowSystem: composition.durability.aclAllowSystem,
        },
      }
    : undefined;
  // One-claim gatekeeper (plan v3 §1): built from the declared
  // config. The budget record is canonical — inside the declared
  // absolute `budgetRoot`, named from the run ID alone — never
  // derived from the --config location, so copying the config to
  // another directory resolves to the same spent budget, and
  // editing statePath cannot reset or move it either: a declared
  // statePath that does not resolve to exactly that canonical
  // path fails closed here, before journal open and before any
  // claim. The budget root must also be the directory holding
  // the continuity anchor: that protected state root is the
  // authoritative continuity location, so a budget root pointed
  // anywhere else (a fresh directory for the same run ID) is
  // rejected here, and moving anchor+journal+budget together is
  // a continuity break that holds at journal open, still before
  // claim. An injected gatekeeper (tests) never widens the
  // declared binding.
  let canonicalGatekeeperPath = null;
  if (cfg.gatekeeper) {
    const anchorDir = dirname(
      resolvePath(configDir, composition.continuityAnchorPath));
    const budgetRoot = resolve(cfg.gatekeeper.budgetRoot);
    const sameDir = process.platform === "win32"
      ? budgetRoot.toLowerCase() === anchorDir.toLowerCase()
      : budgetRoot === anchorDir;
    if (!sameDir) fail("gatekeeper_budget_root_invalid");
    canonicalGatekeeperPath = gatekeeperStatePath(
      join(budgetRoot, "gatekeeper.json"), cfg.gatekeeper.runId);
    if (cfg.gatekeeper.statePath !== null &&
        resolvePath(configDir, cfg.gatekeeper.statePath) !==
          canonicalGatekeeperPath) {
      fail("gatekeeper_state_path_invalid");
    }
  }
  const gatekeeper = dependencies.gatekeeper ?? (cfg.gatekeeper
    ? new ClaimGatekeeper({
        config: cfg.gatekeeper,
        recipientAgentId: cfg.recipientAgentId,
        registrationId: cfg.registrationId,
        statePath: canonicalGatekeeperPath,
        now: dependencies.now,
      })
    : null);
  return createComposition({
    cfg,
    client,
    gatekeeper,
    registration,
    journalDir: resolvePath(configDir, composition.journalDir),
    continuityAnchorPath:
      resolvePath(configDir, composition.continuityAnchorPath),
    stateStorePath: resolvePath(configDir, composition.stateStorePath),
    provisionNewJournal: composition.provisionNewJournal,
    nodeId: composition.nodeId,
    providerSessionRef: composition.providerSessionRef,
    expectedSessionGeneration: composition.expectedSessionGeneration,
    localConfig: composition.localConfig,
    expectedBinding: composition.expectedBinding,
    // External Pool authority only; absent in Gate 1 production.
    pool: dependencies.poolAuthority ?? null,
    // Qualified native transport only; absent = native_unavailable.
    nativeTransport: dependencies.nativeTransport,
    durability: dependencies.durabilityBinding,
    durabilityGuard: dependencies.durabilityGuard ?? durabilityGuard,
    now: dependencies.now,
    setTimer: dependencies.setTimer,
    clearTimer: dependencies.clearTimer,
  });
}
