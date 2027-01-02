// Owned-runtime production wiring (config v2, account
// groups, no Pool): setup verified -> registry load + crash
// reconciliation -> owned launch (local reservation,
// suspended child, thread/start, bounded-grant
// registration) -> finalizeBinding -> active -> delivery
// through composition/sidecar/permit/journal/receipt.
// Claimable lock (plan v0.7 §9.4): the default quota probe
// is real (probeAccountQuota + app-server probe connection)
// but qualified=false until Windows qualification, so
// production claimable=false and stage() refuses before
// mint/reservation/spawn. Only an injected qualified probe
// plus deps.claimable opens it. No fake quota, no Pool
// fallback; injected deps are the simulated test seam.
import fs from "node:fs";
import { join } from "node:path";
import { RuntimeRegistry, RuntimeSupervisor }
  from "../runtime/index.mjs";
import { createDefaultChildAdapter }
  from "../runtime/child-adapter.mjs";
import { SETUP_MANIFEST_NAME, isSetupManifest }
  from "../provision/setup-spec.mjs";
import { pathGuardFromDeps } from "./path-guard.mjs";
import { requestedFromOwnedConfig } from "./config.mjs";
import {
  createBoundedGrantRegistrar, createDefaultRolloutReader,
  createHumanDecisionAdapter,
  createLifecycleJournal,
} from "./adapters.mjs";
import { createProviderConnectionFactory }
  from "./provider-connection.mjs";
import { OwnedDeliveryTransport } from "./delivery-transport.mjs";
import { AccountGroupRegistry }
  from "./account-group-registry.mjs";
import { AccountGroupAuthority }
  from "./account-group-authority.mjs";
import { createReservationClient }
  from "./reservation-client.mjs";
import { createQuotaTracker } from "./quota-observation.mjs";
import { createDefaultQuotaProbe }
  from "./default-quota-probe.mjs";
import { createCloseHandler } from "./settlement-close.mjs";
import { createCompositionAttemptTracker }
  from "../runtime/supervisor-delivery-barrier.mjs";
import { createOwnedFinalizer } from "./wiring-finalizer.mjs";
import { createAccountConfigRefresher }
  from "./account-config-refresh.mjs";
import { loadConfigFile } from "./entrypoint-config.mjs";

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };

export function createOwnedRuntime({
  cfg, env = process.env, fetchImpl, deps = {},
}) {
  const owned = cfg.ownedRuntime;
  const now = deps.now ?? (() => Date.now());
  const guard = deps.guard ?? pathGuardFromDeps({
    deps,
    aclPolicy: owned.durability
      ? { ownerSid: owned.durability.aclOwnerSid,
          allowSystem: owned.durability.aclAllowSystem }
      : null,
  });
  const registryDir = join(owned.stateRoot, "registry");
  const state = {
    supervisor: null, connection: null, composition: null,
    client: null, binding: null, finalized: false,
    finalConfig: null, outstandingCalls: 0,
    staged: false,
  };

  const accountRegistry = new AccountGroupRegistry({
    groups: owned.accountGroups, now,
    publishFile: (path, body) => guard.publishFile(path, body),
    ensureDir: (dir) => guard.ensureProtectedDir(dir),
    createExclusiveFile: (p, b) => guard.createExclusiveFile(p, b),
    // Canonical reconciliation / handoff verifiers are
    // injected authority; absent = fail closed (P1-2).
    verifyReconciliationReceipt:
      deps.verifyReconciliationReceipt ?? null,
    verifyHandoffApproval: deps.verifyHandoffApproval ?? null,
  });
  const bindingGroup = accountRegistry.groupForBinding(
    cfg.recipientAgentId);
  const childAdapter = deps.childAdapter ??
    createDefaultChildAdapter({
      platform: deps.platform ?? process.platform,
      artifact: owned.childAdapter,
    });
  let leaseClient = null;
  const quotaProbe = deps.quotaProbe ??
    createDefaultQuotaProbe({
      registry: accountRegistry, owned, childAdapter, guard,
      getConnection: () => state.connection,
      getCurrentReservation: () => leaseClient?.current ?? null,
      env, now,
    });
  const claimable = deps.claimable === true &&
    typeof quotaProbe === "function" &&
    quotaProbe.qualified === true;
  const quotaTracker = createQuotaTracker({ now });
  // Operator-config consumption (P1-5): CLI disable is a
  // validated revision consumed at claim/final-frame/
  // heartbeat gates; authority loss fences + retires
  // (deferred past the calling gate/broker decision).
  const configRefresher = createAccountConfigRefresher({
    initialCfg: cfg,
    loadCurrent: deps.loadConfig ??
      (deps.configPath
        ? () => loadConfigFile(deps.configPath, env, deps)
        : null),
    registry: accountRegistry,
    getCurrentReservation: () => leaseClient?.current ?? null,
    onAuthorityLost: (code) => {
      queueMicrotask(() => {
        state.supervisor?.fence(code).catch(() => {});
      });
    },
    now,
  });
  leaseClient = createReservationClient({
    registry: accountRegistry, binding: cfg.recipientAgentId,
    probe: quotaProbe, tracker: quotaTracker, now, claimable,
    declaredHomeFacts: {
      accountId: owned.accountId, codexHome: owned.codexHome,
      homeIdentity: owned.homeIdentity,
      accountHomeIdentity: owned.accountHomeIdentity,
      homeRef: owned.homeRef, homeBareName: owned.homeBareName,
      rolloutPath: owned.helper?.rolloutPath ?? null,
    },
    refreshAuthority: () => configRefresher.refresh(),
    platform: deps.platform ?? process.platform,
  });
  // Quota port: stamped reservation-bound observation.
  const quotaProvider = () => {
    const obs = quotaTracker.observation();
    if (!obs) return null;
    return { status: obs.status, percent: obs.percent,
      observedAtMs: obs.observedAtMs,
      validUntilMs: obs.validUntilMs,
      leaseId: obs.reservationId, accountId: obs.accountId };
  };

  const rolloutReader = deps.rolloutReader ??
    createDefaultRolloutReader({
      cfg, getRecord: () => state.supervisor?.record, now,
    });

  // Composition attempt -> durable binding barrier
  // (P1-R2-2): production never calls raw deliver(), so
  // transport forwarded/ambiguous outcomes and runOnce
  // in_doubt/ack_unknown raise the same barrier before
  // any release/close (tracker in supervisor-delivery-
  // barrier.mjs; settlement fences on the broker tag).
  const attemptTracker = createCompositionAttemptTracker({
    binding: cfg.recipientAgentId,
    getBroker: () => state.supervisor?.broker ?? null,
    getLaunchId: () =>
      state.supervisor?.record?.launchId ?? null,
    getCurrentReservation: () => leaseClient?.current ?? null,
    barrierFor: (b) => accountRegistry.barrierFor(b),
    settledAttempt: (b, id) =>
      accountRegistry.settledAttempt(b, id),
    markDeliveryUnresolved: (args) =>
      leaseClient.markDeliveryUnresolved(args),
  });

  const transport = new OwnedDeliveryTransport({
    getConnection: () => state.connection,
    getBinding: () => state.binding,
    rolloutReader,
    now,
    gate: () => {
      if (!state.finalized) return { ok: false };
      if (configRefresher.refresh().code) return { ok: false };
      if (state.supervisor?.claimBlocker() !== null) return { ok: false };
      guard.tightenPosixTree(registryDir);
      const verdict = guard.registryClaimable({
        registryDir, registry: state.registry,
        launchId: state.supervisor.record.launchId,
      });
      return { ok: verdict.claimable };
    },
    onTurnStarted: attemptTracker.turnStarted,
    onSubmissionStarted: attemptTracker.submissionStarted,
    onSubmissionAmbiguous: attemptTracker.submissionAmbiguous,
    onSubmissionAborted: attemptTracker.submissionAborted,
    onTurnSettled: attemptTracker.turnSettled,
  });
  const reservationAuthority = new AccountGroupAuthority({
    getSupervisor: () => state.supervisor,
    getBinding: () => state.binding,
    registry: accountRegistry, tracker: quotaTracker,
    binding: cfg.recipientAgentId, claimable, now,
    refreshAuthority: () => configRefresher.refresh(),
  });

  function verifySetup() {
    const manifestPath = join(owned.stateRoot, SETUP_MANIFEST_NAME);
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); }
    catch { fail("owned_setup_incomplete"); }
    if (!isSetupManifest(manifest) || manifest.complete !== true ||
        manifest.recipientAgentId !== cfg.recipientAgentId) {
      fail("owned_setup_incomplete");
    }
    guard.assertTree([
      { path: owned.stateRoot, kind: "directory" },
      { path: join(owned.stateRoot, "bindings"), kind: "directory" },
      { path: join(owned.stateRoot, "config"), kind: "directory" },
    ]);
    if (!guard.claimable) fail(guard.unavailableCode ??
      "protected_path_unavailable");
  }

  const { beforeActive } = createOwnedFinalizer({
    cfg, owned, env, fetchImpl, deps, state, guard,
    registryDir, now, getLeaseClient: () => leaseClient,
    transport, reservationAuthority,
  });

  async function stage({ approveOutstandingCheckWrite = false } = {}) {
    if (state.staged) fail("owned_runtime_already_staged");
    state.approveOutstandingCheckWrite =
      approveOutstandingCheckWrite ||
      owned.approveOutstandingCheckWrite;
    verifySetup();
    if (!bindingGroup ||
        !bindingGroup.accounts.some(
          (a) => a.accountId === owned.accountId)) {
      fail("account_group_binding_mismatch");
    }
    accountRegistry.load(); // crash reconciliation pre-spawn
    // Protected creation boundary, not plain mkdir.
    guard.ensureProtectedDir(registryDir);
    // Registry routes through the qualified guard.
    state.registry = new RuntimeRegistry(registryDir, { guard });
    guard.tightenPosixTree(registryDir);
    const consumption = guard.assertRegistryConsumption({
      registryDir, registry: state.registry,
    });
    if (!consumption.ok) fail(consumption.code);
    // Claimable lock: no mint/reservation/spawn pre-qualification.
    if (!claimable) fail("account_group_claimable_locked");
    const refreshed = configRefresher.refresh();
    if (refreshed.code) fail(refreshed.code);
    // Lifetime lock inside launch(); unproven priors block.
    try {
      const lifecycleJournal = createLifecycleJournal(
        { stateRoot: owned.stateRoot, guard, now });
      const connectionFactory = deps.connectionFactory ??
        createProviderConnectionFactory({ now,
          policy: owned.policy,
          providerVersionPin: owned.providerVersionPin });
      state.supervisor = new RuntimeSupervisor({
        registry: state.registry,
        leaseClient,
        childAdapter,
        connectionFactory: async (child, requested) => {
          state.connection = await connectionFactory(child, requested);
          return state.connection;
        },
        registrar: deps.registrar ?? createBoundedGrantRegistrar({
          cfg, fetchImpl, env, now,
          revokeGrant: deps.revokeGrant,
          resolveCredential: deps.resolveCredential,
        }),
        journal: lifecycleJournal,
        now,
        setTimer: deps.setTimer, clearTimer: deps.clearTimer,
        sourceEnv: env,
        quotaProvider,
        approvalAuthorizer: deps.approvalAuthorizer ?? null,
        beforeActive,
      });
      const status = await state.supervisor.launch(
        requestedFromOwnedConfig(cfg));
      state.staged = true;
      return { ok: true, status, finalized: state.finalizedResult,
        finalConfig: state.finalConfig };
    } catch (err) {
      state.composition?.close();
      state.composition = null;
      throw err;
    }
  }

  async function runOnce() {
    if (!state.staged || !state.finalized || !state.composition) {
      return { state: "held", code: "owned_runtime_not_active" };
    }
    const refreshed = configRefresher.refresh();
    if (refreshed.code) {
      return { state: "held", code: refreshed.code };
    }
    const blocker = state.supervisor.claimBlocker();
    if (blocker) return { state: "held", code: blocker };
    guard.tightenPosixTree(registryDir);
    const verdict = guard.registryClaimable({
      registryDir, registry: state.registry,
      launchId: state.supervisor.record.launchId,
    });
    if (!verdict.claimable) return { state: "held", code: verdict.code };
    let result;
    try {
      result = await state.composition.runOnce();
    } catch (err) {
      // A forwarded attempt whose runOnce fails is delivery
      // uncertainty: barrier before the error propagates,
      // never a silent clean close afterwards.
      attemptTracker.runOnceFailed(err);
      throw err;
    }
    return attemptTracker.settleRunOnce(result);
  }

  const close = createCloseHandler(
    { state, guard, registryDir, now });

  return Object.freeze({
    stage, runOnce, close,
    get supervisor() { return state.supervisor; },
    get composition() { return state.composition; },
    get transport() { return transport; },
    get reservationAuthority() { return reservationAuthority; },
    get poolAuthority() { return reservationAuthority; },
    get accountRegistry() { return accountRegistry; },
    get claimable() { return claimable; },
    get guard() { return guard; },
    get finalized() { return state.finalizedResult ?? null; },
    humanDecision: createHumanDecisionAdapter({
      supervisor: { get broker() { return state.supervisor?.broker; } },
      allowedHumanIds: deps.humanIds ?? [],
    }),
    status: () => ({
      ...(state.supervisor?.status() ??
        { launched: false }),
      claimable: claimable &&
        state.supervisor?.status()?.claimable === true,
      quotaProbeQualified: quotaProbe?.qualified === true,
      accountGroups: accountRegistry.status(),
      accountConfig: configRefresher.status(),
    }),
  });
}
