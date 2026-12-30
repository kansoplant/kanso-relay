// Composition fault-test harness: real journal on a temp disk, real
// RelayClient/runOnce against MockRelay DTO state, MockCodexSeam as
// the clearly-simulated native transport behind the production
// adapter, scriptable external Pool authority fake. Simulated only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RelayClient } from "../../src/relay/client.mjs";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { createComposition } from "../../src/composition/index.mjs";
import { MockCodexSeam, makeRegistration } from "../../src/codex-b/mock-seam.mjs";
import { UPSTREAM_PIN } from "../../src/codex-b/contract.mjs";
import { FakeClock, IDS, MockRelay } from "./mock-relay.mjs";

export { FakeClock, IDS };

export const LOCAL_CONFIG = Object.freeze({
  homeBareName: ".codex-2",
  homeRealPath: "/local/homes/.codex-2",
  workspaceCwd: "/local/workspace/project",
  model: "model-a",
  allowedModels: ["model-a"],
  policy: {
    sandbox: "readOnly", approval: "on-request",
    networkAccess: false, mcpServers: [], hookTrust: "trusted",
  },
});

export function registrationFixture(overrides = {}) {
  return {
    schemaVersion: 1,
    registrationId: IDS.registrationId,
    registrationGeneration: 3,
    recipientId: IDS.recipientId,
    providerKind: "codex",
    routeKind: "queue",
    homeRef: "codex-home-a",
    homeIdentityLocal: "vol1:file42",
    accountHomeIdentity: "acct-home-a",
    providerThreadRef: "thread-1",
    workspaceRef: "side-project",
    providerVersionPin: "codex-1.2.3+sha256:abc",
    poolLeaseRequirement: {
      mode: "check", leaseScope: "inject_only", ownership: "external_owned",
    },
    enabled: true,
    ...overrides,
  };
}

/** Operator-pinned exact binding matching the fixtures below. */
export function expectedBindingFixture(overrides = {}) {
  return {
    registrationId: IDS.registrationId,
    recipientId: IDS.recipientId,
    generation: 3,
    homeIdentity: "vol1:file42",
    homeBareName: LOCAL_CONFIG.homeBareName,
    threadId: "thread-1",
    workspaceCwd: LOCAL_CONFIG.workspaceCwd,
    model: LOCAL_CONFIG.model,
    policy: { ...LOCAL_CONFIG.policy },
    ...overrides,
  };
}

/**
 * External Pool authority fake: one lease state behind both the
 * journal PoolLeaseChecker port (`check`) and the adapter fencing
 * port (`checkLease`/`readiness`/`snapshot`). Not the in-memory
 * reference Pool; `leaseScript` scripts fencing failures.
 */
export class FakePool {
  constructor(clock) {
    this.clock = clock;
    this.calls = [];
    this.leaseCalls = [];
    this.leaseScript = null;
    this.lease = {
      poolLeaseRef: "pool-lease-1", fencingEpoch: 11,
      expiresAtMs: clock.now() + 3_600_000,
    };
    this.script = null;
  }
  readiness({ registrationId, homeIdentity } = {}) {
    this.leaseCalls.push({ kind: "readiness", registrationId, homeIdentity });
    if (registrationId !== IDS.registrationId ||
        homeIdentity !== "vol1:file42") {
      return { ok: false, outcome: "refused", code: "successor_not_qualified" };
    }
    return { ok: true, homeIdentity };
  }
  checkLease({ leaseId, epoch, homeIdentity, registrationId } = {}, phase) {
    this.leaseCalls.push({ kind: "checkLease", leaseId, epoch, phase });
    if (this.leaseScript) return this.leaseScript({ leaseId, epoch, phase }, this);
    if (leaseId !== this.lease.poolLeaseRef ||
        epoch !== this.lease.fencingEpoch ||
        registrationId !== IDS.registrationId ||
        homeIdentity !== "vol1:file42") {
      return { ok: false, outcome: "refused", code: "pool_lease_fencing" };
    }
    if (this.clock.now() >= this.lease.expiresAtMs) {
      return { ok: false, outcome: "waiting", code: "pool_lease_expired" };
    }
    return { ok: true, validUntilMs: this.lease.expiresAtMs };
  }
  snapshot() {
    return Object.freeze([Object.freeze({
      homeIdentity: "vol1:file42", registrationId: IDS.registrationId,
      epoch: this.lease.fencingEpoch, leased: true, held: false,
    })]);
  }
  async check(request) {
    this.calls.push(request);
    if (this.script) return this.script(request, this);
    return {
      kind: "ok",
      registrationId: request.registrationId,
      registrationGeneration: request.registrationGeneration,
      sessionGeneration: request.sessionGeneration,
      recipientId: request.recipientId,
      homeRef: request.homeRef,
      ownership: request.expectedOwnership,
      leaseScope: request.expectedLeaseScope,
      ...this.lease,
    };
  }
}

export function setupComposition(t, options = {}) {
  const clock = new FakeClock();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanso-composition-"));
  fs.chmodSync(root, 0o700);
  const journalDir = path.join(root, "journal");
  const anchorPath = path.join(root, "journal.anchor.json");
  const stateStorePath = path.join(root, "composition-state.json");
  const relay = new MockRelay({ clock });
  const env = {
    KANSO_RELAY_AGENT_TOKEN: relay.agentToken,
    KANSO_RELAY_NODE_TOKEN: relay.nodeToken,
  };
  const cfg = validateRelayConfig({
    enabled: true, mode: "single_route",
    baseUrl: "https://relay.example",
    recipientAgentId: IDS.recipientId,
    registrationId: IDS.registrationId,
  }, env);
  const client = new RelayClient(cfg, { fetchImpl: relay.fetch, env });
  const pool = new FakePool(clock);
  const seamRegistration = makeRegistration({
    recipientId: IDS.recipientId,
    generation: 3,
    threadId: "thread-1",
    homeIdentity: "vol1:file42",
    workspaceCwd: LOCAL_CONFIG.workspaceCwd,
    model: LOCAL_CONFIG.model,
    allowedModels: [...LOCAL_CONFIG.allowedModels],
    policy: { ...LOCAL_CONFIG.policy },
  });
  const seam = new MockCodexSeam({
    registration: seamRegistration,
    snapshot: { threadId: "thread-1", homeIdentity: "vol1:file42" },
    ...(options.seam ?? {}),
  });
  // Simulated native transport: provenance pin matches the freeze,
  // nativeLinked stays false — proves wiring logic, not native.
  seam.available = true;
  seam.describe = () => ({
    repository: UPSTREAM_PIN.repository,
    revision: UPSTREAM_PIN.revision,
    features: UPSTREAM_PIN.features,
    nativeLinked: false,
  });
  const timers = [];
  const deps = {
    cfg, client,
    registration: registrationFixture(),
    journalDir, continuityAnchorPath: anchorPath,
    stateStorePath,
    pool,
    nativeTransport: seam,
    expectedBinding: expectedBindingFixture(),
    localConfig: LOCAL_CONFIG,
    nodeId: IDS.nodeId,
    providerSessionRef: "provider-session-1",
    expectedSessionGeneration: 7,
    now: clock.now,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.cleared = true; },
    ...(options.deps ?? {}),
  };
  let composition = createComposition({
    ...deps, provisionNewJournal: true,
  });
  t.after(() => {
    try { composition.close(); } catch { /* already closed */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const ctx = {
    clock, root, journalDir, anchorPath, stateStorePath,
    relay, cfg, client, pool, seam, timers, deps,
    get composition() { return composition; },
    sendCount: () =>
      seam.calls.filter((c) => c.name === "sendIfLoaded").length,
    transitions: () =>
      composition.journal.allRecords.map((r) => r.transition),
    /** Crash + restart: journal lock drops, server state persists. */
    restart(overrides = {}) {
      composition.journal.simulateCrashForTest();
      composition = createComposition({ ...deps, ...overrides });
      return composition;
    },
  };
  return ctx;
}
