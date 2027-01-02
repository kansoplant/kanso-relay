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
import { finalizeBinding, readCommittedConfig }
  from "../provision/finalize.mjs";
import { SETUP_MANIFEST_NAME, isSetupManifest }
  from "../provision/setup-spec.mjs";
import { OUTSTANDING_WRITE_NOT_APPROVED }
  from "../provision/preflight-outcome.mjs";
import { createProductionComposition }
  from "../composition/production.mjs";
import { RelayClient } from "../relay/client.mjs";
import { validateRelayConfig } from "../relay/config.mjs";
import { pathGuardFromDeps } from "./path-guard.mjs";
import { requestedFromOwnedConfig } from "./config.mjs";
import {
  createBoundedGrantRegistrar, createDefaultRolloutReader,
  createHumanDecisionAdapter, createJournalInitializer,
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
import { buildFinalConfig, buildRegistrationCache }
  from "./final-config.mjs";
import { createCloseHandler } from "./settlement-close.mjs";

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
  leaseClient = createReservationClient({
    registry: accountRegistry, binding: cfg.recipientAgentId,
    probe: quotaProbe, tracker: quotaTracker, now, claimable,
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

  const transport = new OwnedDeliveryTransport({
    getConnection: () => state.connection,
    getBinding: () => state.binding,
    rolloutReader,
    now,
    gate: () => {
      if (!state.finalized) return { ok: false };
      if (state.supervisor?.claimBlocker() !== null) return { ok: false };
      guard.tightenPosixTree(registryDir);
      const verdict = guard.registryClaimable({
        registryDir, registry: state.registry,
        launchId: state.supervisor.record.launchId,
      });
      return { ok: verdict.claimable };
    },
    onTurnStarted: (turnId) => {
      const broker = state.supervisor?.broker;
      if (broker?.beginTurn) broker.beginTurn(turnId);
      else broker?.beginSubmission?.({ turnId });
    },
    onSubmissionStarted: () =>
      state.supervisor?.broker?.beginSubmission?.(),
    onSubmissionAborted: (code) =>
      state.supervisor?.broker?.abortSubmission?.(code),
    onTurnSettled: (turnId) => state.supervisor?.broker?.endTurn?.(turnId),
  });
  const reservationAuthority = new AccountGroupAuthority({
    getSupervisor: () => state.supervisor,
    getBinding: () => state.binding,
    registry: accountRegistry, tracker: quotaTracker,
    binding: cfg.recipientAgentId, claimable, now,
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

  async function preflight({ approveOutstandingCheckWrite }) {
    const blockers = [];
    if (!guard.claimable) blockers.push(guard.unavailableCode);
    guard.tightenPosixTree(registryDir);
    const consumption = guard.assertRegistryConsumption({
      registryDir, registry: state.registry,
    });
    if (!consumption.ok) blockers.push(consumption.code);
    const loaded = state.connection
      ? await state.connection.loadedThreads().catch(() => [])
      : [];
    if (!loaded.includes(state.binding.threadId)) {
      blockers.push("thread_not_loaded");
    }
    if (blockers.length > 0) {
      return { evidence: { blockers, preFenceReady: false,
        outstanding: { called: false } } };
    }
    if (!approveOutstandingCheckWrite) {
      // Read-only ending: outstanding-check write withheld.
      return { evidence: {
        blockers: [OUTSTANDING_WRITE_NOT_APPROVED],
        preFenceReady: false, outstanding: { called: false },
      } };
    }
    // Consume committed config via the manifest pointer.
    const committed = readCommittedConfig(owned.stateRoot, { guard });
    const finalCfg = validateRelayConfig(
      JSON.parse(committed.files["config.json"]), env);
    state.finalConfig = finalCfg;
    const client = new RelayClient(finalCfg, {
      env, ...(fetchImpl ? { fetchImpl } : {}),
    });
    const outstanding = client.outstandingCheck.bind(client);
    client.outstandingCheck = async (body) => {
      state.outstandingCalls += 1;
      return outstanding(body);
    };
    state.client = client;
    state.composition = createProductionComposition({
      cfg: finalCfg, client,
      configPath: join(owned.stateRoot, "config", "manifest.json"),
      dependencies: {
        nativeTransport: transport,
        reservationAuthority,
        durabilityBinding: guard.durability ?? undefined,
        inspector: guard.inspector ?? undefined,
        durabilityGuard: guard.windows && guard.aclPolicy
          ? { platform: "windows", aclPolicy: guard.aclPolicy }
          : undefined,
        now,
        setTimer: deps.setTimer, clearTimer: deps.clearTimer,
      },
    });
    const readiness = await state.composition.readiness();
    if (!readiness.ready) {
      return { evidence: {
        blockers: [readiness.code], preFenceReady: false,
        outstanding: { called: state.outstandingCalls > 0 },
      } };
    }
    return { evidence: {
      blockers: [], preFenceReady: true,
      outstanding: { called: state.outstandingCalls > 0 },
    } };
  }

  async function beforeActive({ registration, threadId }) {
    // Home facts from the reserved account only.
    const reserved = leaseClient.current;
    const home = {
      homeIdentity: owned.homeIdentity,
      accountHomeIdentity: owned.accountHomeIdentity,
      homeRef: owned.homeRef,
      homeBareName: owned.homeBareName,
      codexHome: reserved?.account?.home ?? owned.codexHome,
    };
    state.binding = {
      active: true,
      threadId,
      homeIdentity: home.homeIdentity,
      workspaceCwd: owned.cwd,
      model: owned.model,
      registrationId: registration.registrationId,
      registrationGeneration: registration.registrationGeneration,
      sessionGeneration: registration.sessionGeneration,
      recipientId: cfg.recipientAgentId,
      homeRef: home.homeRef,
      accountId: reserved?.account?.accountId ?? owned.accountId,
      groupId: reserved?.group?.groupId ?? null,
    };
    const current = readCommittedConfig(owned.stateRoot, { guard });
    const revision = (current?.revision ?? 0) + 1;
    const approve = state.approveOutstandingCheckWrite === true;
    const result = await finalizeBinding({
      stateRoot: owned.stateRoot,
      registrationId: registration.registrationId,
      receipt: registration,
      registrationCache: buildRegistrationCache(
        { cfg, receipt: registration, threadId, home }),
      finalConfig: buildFinalConfig(
        { cfg, receipt: registration, threadId, revision,
          home }),
      revision,
      journalInitializer: deps.journalInitializer ??
        createJournalInitializer({ guard, now }),
      runPreflight: () => preflight(
        { approveOutstandingCheckWrite: approve }),
      approveOutstandingCheckWrite: approve,
      guard, now,
    });
    state.finalizedResult = result;
    if (!result.claimable) {
      state.composition?.close();
      state.composition = null;
      return { activate: false,
        code: result.preflight.expectedReadOnly
          ? OUTSTANDING_WRITE_NOT_APPROVED
          : result.preflight.blockers[0] ?? "owned_preflight_blocked" };
    }
    state.finalized = true;
    return { activate: true };
  }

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
    const blocker = state.supervisor.claimBlocker();
    if (blocker) return { state: "held", code: blocker };
    guard.tightenPosixTree(registryDir);
    const verdict = guard.registryClaimable({
      registryDir, registry: state.registry,
      launchId: state.supervisor.record.launchId,
    });
    if (!verdict.claimable) return { state: "held", code: verdict.code };
    return state.composition.runOnce();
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
    }),
  });
}
