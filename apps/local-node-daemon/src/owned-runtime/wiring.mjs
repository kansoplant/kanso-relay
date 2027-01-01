// Owned-runtime production wiring (PR #133 findings 1/2/10):
// the staged path entrypoint run/run-once takes when config
// declares ownedRuntime —
//
//   setup verified (provision manifest complete, protected
//   state root) -> registry lock + reconciliation -> owned
//   launch (lease, suspended child, thread/start, bounded-
//   grant registration) -> finalizeBinding (once-only journal
//   namespace, registration cache + final config manifest
//   commit, full preflight) -> active/claimable -> delivery
//   through the existing composition/sidecar/permit/journal/
//   receipt path over the retained connection.
//
// Fail-closed defaults: native child adapter, Pool endpoint,
// registration grant, rollout reader and Windows durability
// qualification are all absent until configured/qualified;
// each absence refuses before claim with a stable code.
// Injected deps are the simulated test seam only.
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
  createLifecycleJournal, createPoolLeaseClient,
} from "./adapters.mjs";
import { createProviderConnectionFactory }
  from "./provider-connection.mjs";
import { OwnedDeliveryTransport } from "./delivery-transport.mjs";
import { OwnedPoolAuthority } from "./pool-authority.mjs";
import { createQuotaObservation }
  from "./quota-observation.mjs";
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

  // Quota observation: profile status via refresh + profile
  // inspection after acquire/activate/renew (quota-
  // observation.mjs); percent Pool sends is additional only.
  const baseLeaseClient = deps.leaseClient ?? createPoolLeaseClient({
    cfg, fetchImpl, env, resolveCredential: deps.resolveCredential,
    now,
  });
  const { tracker: quotaTracker, leaseClient } =
    createQuotaObservation({ baseLeaseClient, now });
  const quotaProvider = deps.quotaProvider ??
    (() => quotaTracker.observation());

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
  const poolAuthority = new OwnedPoolAuthority({
    getSupervisor: () => state.supervisor,
    getBinding: () => state.binding,
    // Final gate sees the stamped, lease-bound observation;
    // stale/unknown/unbound quota refuses there too. An
    // injected provider must return that same stamped shape
    // — a bare percent is unknown, never stamped fresh here.
    quotaProvider: deps.quotaProvider ??
      (() => quotaTracker.observation()),
    now,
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
      // Read-only ending: the outstanding-check write (which
      // composition readiness performs) is withheld entirely.
      return { evidence: {
        blockers: [OUTSTANDING_WRITE_NOT_APPROVED],
        preFenceReady: false, outstanding: { called: false },
      } };
    }
    // Consume the committed config through the manifest
    // pointer, exactly as a restart would read it.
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
        poolAuthority,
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

  async function beforeActive({ record, registration, threadId }) {
    // Home facts resolved from the leased profile's mapping
    // (record.lease), never the top-level default home.
    const home = {
      homeIdentity: record?.lease?.homeIdentity ??
        owned.homeIdentity,
      accountHomeIdentity:
        record?.lease?.accountHomeIdentity ??
        owned.accountHomeIdentity,
      homeRef: record?.lease?.homeRef ?? owned.homeRef,
      homeBareName: record?.lease?.homeBareName ??
        owned.homeBareName,
      codexHome: record?.lease?.codexHome ?? owned.codexHome,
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
    // Protected creation boundary (finding 6), not plain mkdir.
    guard.ensureProtectedDir(registryDir);
    // Registry publication/consumption routes through the same
    // qualified guard as config/journal state (finding 7).
    state.registry = new RuntimeRegistry(registryDir, { guard });
    guard.tightenPosixTree(registryDir);
    const consumption = guard.assertRegistryConsumption({
      registryDir, registry: state.registry,
    });
    if (!consumption.ok) fail(consumption.code);
    // Supervisor acquires the registry lifetime lock inside
    // launch() before minting; reconcile below is the
    // pre-spawn gate, launch re-asserts it under lock. A
    // prior `failed` record without positive settlement
    // evidence blocks exactly like an unresolved one.
    try {
      // No pre-fail on unresolved priors here: supervisor
      // launch first attempts rejected-lease recovery under
      // the lifetime lock, then blocks on anything unproven.
      const lifecycleJournal = createLifecycleJournal(
        { stateRoot: owned.stateRoot, guard, now });
      const connectionFactory = deps.connectionFactory ??
        createProviderConnectionFactory({ now,
          policy: owned.policy,
          providerVersionPin: owned.providerVersionPin });
      state.supervisor = new RuntimeSupervisor({
        registry: state.registry,
        leaseClient,
        childAdapter: deps.childAdapter ?? createDefaultChildAdapter({
          platform: deps.platform ?? process.platform,
          artifact: owned.childAdapter,
        }),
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
    get poolAuthority() { return poolAuthority; },
    get guard() { return guard; },
    get finalized() { return state.finalizedResult ?? null; },
    humanDecision: createHumanDecisionAdapter({
      supervisor: { get broker() { return state.supervisor?.broker; } },
      allowedHumanIds: deps.humanIds ?? [],
    }),
    status: () => state.supervisor?.status() ??
      { launched: false, claimable: false },
  });
}
