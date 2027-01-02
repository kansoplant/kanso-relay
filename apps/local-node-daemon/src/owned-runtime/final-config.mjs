// Final config + registration cache built at binding
// finalization (plan v0.5 §7): the committed config is a full
// relay config v1 whose composition points at the fresh
// per-registration journal namespace and the exact expected
// binding from the registration receipt + acknowledged
// thread. It is consumed through the manifest commit pointer
// (loadConfigFile on config/manifest.json), never hand-edited.
import { join } from "node:path";

export function buildRegistrationCache({ cfg, receipt, threadId, home = null }) {
  const owned = cfg.ownedRuntime;
  const resolved = { ...owned, ...(home ?? {}) };
  return Object.freeze({
    schemaVersion: 1,
    registrationId: receipt.registrationId,
    registrationGeneration: receipt.registrationGeneration,
    recipientId: cfg.recipientAgentId,
    providerKind: "codex",
    routeKind: "queue",
    homeRef: resolved.homeRef,
    homeIdentityLocal: resolved.homeIdentity,
    accountHomeIdentity: resolved.accountHomeIdentity,
    providerThreadRef: threadId,
    workspaceRef: owned.workspaceRef,
    providerVersionPin: owned.providerVersionPin,
    // Supervisor owns the local account reservation; the
    // sidecar observes it. Field name is the existing
    // composition port shape, value is reservation-scoped.
    poolLeaseRequirement: Object.freeze({
      mode: "acquire",
      leaseScope: "session_processing",
      ownership: "sidecar_owned",
    }),
    enabled: true,
  });
}

export function buildFinalConfig({ cfg, receipt, threadId, revision, home = null }) {
  const owned = cfg.ownedRuntime;
  const resolved = { ...owned, ...(home ?? {}) };
  const bindingDir = join(
    owned.stateRoot, "bindings", receipt.registrationId);
  return Object.freeze({
    version: 1,
    enabled: true,
    mode: "single_route",
    baseUrl: cfg.baseUrl,
    recipientAgentId: cfg.recipientAgentId,
    registrationId: receipt.registrationId,
    agentTokenEnv: cfg.agentTokenEnv,
    nodeTokenEnv: cfg.nodeTokenEnv,
    timeoutMs: cfg.timeoutMs,
    stateDir: owned.stateRoot,
    // Embedded owned runtime carries the SELECTED
    // account's facts (P1-6), never home B + identity A.
    ownedRuntime: Object.freeze({ ...owned,
      accountId: resolved.accountId ?? owned.accountId,
      codexHome: resolved.codexHome,
      homeIdentity: resolved.homeIdentity,
      accountHomeIdentity: resolved.accountHomeIdentity,
      homeRef: resolved.homeRef,
      homeBareName: resolved.homeBareName,
    }),
    composition: Object.freeze({
      version: 1,
      journalDir: join(bindingDir, "journal"),
      continuityAnchorPath: join(bindingDir, "continuity-anchor.json"),
      stateStorePath: join(bindingDir, "state-store.json"),
      registrationPath: join(owned.stateRoot, "config", "revisions",
        String(revision), "registration.json"),
      nodeId: owned.nodeId,
      providerSessionRef: threadId,
      expectedSessionGeneration: receipt.sessionGeneration,
      provisionNewJournal: false,
      localConfig: Object.freeze({
        homeBareName: resolved.homeBareName,
        homeRealPath: resolved.codexHome,
        workspaceCwd: owned.cwd,
        model: owned.model,
        allowedModels: owned.allowedModels,
        policy: owned.policy,
      }),
      expectedBinding: Object.freeze({
        registrationId: receipt.registrationId,
        recipientId: cfg.recipientAgentId,
        generation: receipt.registrationGeneration,
        homeIdentity: resolved.homeIdentity,
        homeBareName: resolved.homeBareName,
        threadId,
        workspaceCwd: owned.cwd,
        model: owned.model,
        policy: owned.policy,
      }),
      // Composition authority port kind (existing validator
      // shape); the authority is the local reservation one.
      pool: Object.freeze({ kind: "external" }),
      native: Object.freeze({ kind: "unavailable" }),
      ...(owned.durability
        ? { durability: Object.freeze({
            aclOwnerSid: owned.durability.aclOwnerSid,
            aclAllowSystem: owned.durability.aclAllowSystem,
          }) }
        : {}),
    }),
  });
}
