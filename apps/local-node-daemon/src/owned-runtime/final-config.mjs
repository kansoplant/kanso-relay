// Final config + registration cache built at binding
// finalization (plan v0.5 §7): the committed config is a full
// relay config v1 whose composition points at the fresh
// per-registration journal namespace and the exact expected
// binding from the registration receipt + acknowledged
// thread. It is consumed through the manifest commit pointer
// (loadConfigFile on config/manifest.json), never hand-edited.
import { join } from "node:path";

export function buildRegistrationCache({ cfg, receipt, threadId }) {
  const owned = cfg.ownedRuntime;
  return Object.freeze({
    schemaVersion: 1,
    registrationId: receipt.registrationId,
    registrationGeneration: receipt.registrationGeneration,
    recipientId: cfg.recipientAgentId,
    providerKind: "codex",
    routeKind: "queue",
    homeRef: owned.homeRef,
    homeIdentityLocal: owned.homeIdentity,
    accountHomeIdentity: owned.accountHomeIdentity,
    providerThreadRef: threadId,
    workspaceRef: owned.workspaceRef,
    providerVersionPin: owned.providerVersionPin,
    // Supervisor owns the Pool lease (acquire/renew/release);
    // the sidecar observes it. Not external_owned.
    poolLeaseRequirement: Object.freeze({
      mode: "acquire",
      leaseScope: "session_processing",
      ownership: "sidecar_owned",
    }),
    enabled: true,
  });
}

export function buildFinalConfig({ cfg, receipt, threadId, revision }) {
  const owned = cfg.ownedRuntime;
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
    ownedRuntime: cfg.ownedRuntime,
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
        homeBareName: owned.homeBareName,
        homeRealPath: owned.codexHome,
        workspaceCwd: owned.cwd,
        model: owned.model,
        allowedModels: owned.allowedModels,
        policy: owned.policy,
      }),
      expectedBinding: Object.freeze({
        registrationId: receipt.registrationId,
        recipientId: cfg.recipientAgentId,
        generation: receipt.registrationGeneration,
        homeIdentity: owned.homeIdentity,
        homeBareName: owned.homeBareName,
        threadId,
        workspaceCwd: owned.cwd,
        model: owned.model,
        policy: owned.policy,
      }),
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
