// Binding finalization for the owned runtime (split from
// wiring.mjs for ES-21): preflight over the committed
// config + composition readiness, and beforeActive, which
// carries the SELECTED account's verified home facts
// (P1-6) into the binding, registration cache and final
// config — never the declared account's identities paired
// with another account's home.
import { join } from "node:path";
import { finalizeBinding, readCommittedConfig }
  from "../provision/finalize.mjs";
import { OUTSTANDING_WRITE_NOT_APPROVED }
  from "../provision/preflight-outcome.mjs";
import { createProductionComposition }
  from "../composition/production.mjs";
import { RelayClient } from "../relay/client.mjs";
import { validateRelayConfig } from "../relay/config.mjs";
import { createJournalInitializer } from "./adapters.mjs";
import { buildFinalConfig, buildRegistrationCache }
  from "./final-config.mjs";

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };

export function createOwnedFinalizer({
  cfg, owned, env, fetchImpl, deps, state, guard,
  registryDir, now, getLeaseClient, transport,
  reservationAuthority,
}) {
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
    // Selected account's own home facts only (P1-6):
    // verified at reservation, carried into binding,
    // registration cache and final config unchanged.
    const reserved = getLeaseClient()?.current;
    const facts = reserved?.homeFacts;
    if (!facts || facts.accountId !==
        reserved.account.accountId ||
        facts.groupId !== reserved.group.groupId) {
      fail("account_home_identity_unresolved");
    }
    const home = { ...facts };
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
      accountId: facts.accountId,
      groupId: facts.groupId,
      accountHomeIdentity: facts.accountHomeIdentity,
      homeBareName: facts.homeBareName,
      codexHome: facts.codexHome,
      canonicalHomeKey: facts.canonicalHomeKey,
      nativeHomeIdentity: facts.nativeHomeIdentity,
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
  return { beforeActive };
}
