// Simulated supervisor harness: fake local reservation
// client, fake suspended-in-Job child, fake anchor
// connection, fake registrar. No real account, home,
// credential or process; no Pool profile anywhere.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RuntimeRegistry, RuntimeSupervisor }
  from "../../src/runtime/index.mjs";
import { registryOptionsForHost }
  from "../fixtures/windows-protector.mjs";

export const requested = (overrides = {}) => ({
  agentId: "agent-1", accountId: "acct-1", groupId: "grp-1",
  accountGroups: [{ groupId: "grp-1", binding: "agent-1",
    accounts: [{ accountId: "acct-1", home: "/sim/codex-home" },
      { accountId: "acct-2", home: "/sim/codex-home-2" }] }],
  accountHomeIdentity: "acct-home-1", homeRef: "home-a",
  homeBareName: ".codex-1",
  homeIdentity: "home-hash-1", codexHome: "/sim/codex-home",
  cwd: "/sim/work", executable: "/sim/codex",
  model: "sim-model", policy: "on-request", ...overrides,
});

export function makeClock(start = 1_000_000) {
  let now = start;
  const timers = [];
  return {
    now: () => now,
    advance: (ms) => { now += ms; },
    setTimer: (fn, ms) => {
      const t = { fn, at: now + ms, cleared: false, unref() {} };
      timers.push(t);
      return t;
    },
    clearTimer: (t) => { if (t) t.cleared = true; },
    fireDue: () => {
      for (const t of timers.splice(0)) {
        if (!t.cleared && t.at <= now) t.fn();
        else if (!t.cleared) timers.push(t);
      }
    },
  };
}

export function makeLeaseClient(clock, overrides = {}) {
  const calls = [];
  // Simulated reservation facts: registry selects the
  // account, epoch is the durable registry epoch (3 here,
  // never a local constant), home is that account's home.
  return {
    calls,
    async acquire(args) {
      calls.push(["acquire", args]);
      if (overrides.onAcquire) return overrides.onAcquire(args);
      if (overrides.acquireFails) throw new Error("registry_down");
      const accountId = overrides.accountId ??
        args.accountId ?? "acct-1";
      const home = overrides.home ??
        (accountId === "acct-2"
          ? "/sim/codex-home-2" : "/sim/codex-home");
      const homeFacts = "homeFacts" in overrides
        ? overrides.homeFacts
        : accountId === "acct-2"
          ? { accountId, groupId: args.groupId ?? "grp-1",
              codexHome: home, canonicalHome: home,
              canonicalHomeKey: home,
              nativeHomeIdentity: "1:2002",
              homeIdentity: "1:2002",
              accountHomeIdentity: "acct-home-2",
              homeRef: "home-b", homeBareName: ".codex-2",
              providerIdentityHash: null, rolloutPath: null }
          : { accountId, groupId: args.groupId ?? "grp-1",
              codexHome: home, canonicalHome: home,
              canonicalHomeKey: home,
              nativeHomeIdentity: "1:1001",
              homeIdentity: "home-hash-1",
              accountHomeIdentity: "acct-home-1",
              homeRef: "home-a", homeBareName: ".codex-1",
              providerIdentityHash: null, rolloutPath: null };
      return { ok: true, leaseId: "lease-1", token: "sim-token",
        accountId, groupId: args.groupId ?? "grp-1",
        epoch: overrides.epoch ?? 3,
        home, homeFacts,
        expiresAtMs: clock.now() + 600_000, renewAfterSeconds: 60,
        quotaRemainingPercent: 80 };
    },
    async activate(args) {
      calls.push(["activate", args]);
      if (overrides.onActivate) return overrides.onActivate(args);
      if (overrides.activateFails) throw new Error("registry_down");
      return { ok: true, leaseId: args.leaseId };
    },
    async renew(args) {
      calls.push(["renew", args]);
      if (overrides.onRenew) return overrides.onRenew(args);
      if (overrides.renewFails) throw new Error("lease_revoked");
      return { ok: true, leaseId: args.leaseId,
        accountId: args.accountId ?? null,
        groupId: "grp-1", epoch: args.epoch ?? 3,
        expiresAtMs: clock.now() + 600_000, renewAfterSeconds: 60,
        quotaRemainingPercent: 80 };
    },
    async quiesce(args) {
      calls.push(["quiesce", args]);
      if (overrides.onQuiesce) return overrides.onQuiesce(args);
      if (overrides.quiesceFails) throw new Error("registry_down");
      return { ok: true, quiesced: true, local: true,
        leaseId: args.leaseId };
    },
    markChildCreated(args) {
      calls.push(["markChildCreated", args]);
      if (overrides.onMarkChildCreated) {
        return overrides.onMarkChildCreated(args);
      }
      return { ok: true };
    },
    async profile(accountId) {
      calls.push(["profile", accountId]);
      return { ok: true, accountId, status: "ready",
        reserved: overrides.profileReserved === true,
        quotaObservationValid: false };
    },
    async release(args) {
      calls.push(["release", args]);
      if (overrides.onRelease) return overrides.onRelease(args);
      if (overrides.releaseRefuses) return { ok: false };
      return { ok: true, leaseId: args.leaseId };
    },
  };
}

export function makeChild(overrides = {}) {
  const calls = [];
  return {
    pid: 4242, creationIdentity: "created-sim-1",
    suspended: true, jobAssigned: true, alive: true, calls,
    async resume() { calls.push("resume"); },
    async terminateTree() {
      calls.push("terminateTree");
      if (overrides.exitVerifiable !== false) this.alive = false;
    },
    async verifyExit() {
      calls.push("verifyExit");
      return overrides.exitVerifiable !== false;
    },
    ...overrides.extra,
  };
}

export function makeConnection(overrides = {}) {
  const calls = [];
  let serverHandler = null;
  let closeHandler = null;
  const loaded = new Set(overrides.loadedBefore ?? []);
  return {
    calls, loaded,
    async proveOwnedChild() {
      calls.push("proveOwnedChild");
      return { owned: overrides.foreignServer !== true };
    },
    async loadedThreads() { return [...loaded]; },
    async threadStart() {
      calls.push("threadStart");
      if (overrides.threadStartError) {
        if (overrides.ambiguousThreadId) {
          loaded.add(overrides.ambiguousThreadId);
        }
        const e = new Error(overrides.threadStartError);
        e.code = overrides.threadStartError;
        throw e;
      }
      const threadId = overrides.threadId ?? "thread-sim-1";
      if (overrides.threadLoaded !== false) loaded.add(threadId);
      return { threadId };
    },
    async turnStart(args) {
      calls.push(["turnStart", args]);
      if (overrides.turnStart) return overrides.turnStart(args);
      return { turnId: "turn-sim-1" };
    },
    async waitTurnCompleted(turnId) {
      calls.push(["waitTurnCompleted", turnId]);
      if (overrides.waitTurn) return overrides.waitTurn(turnId);
      return { status: "completed" };
    },
    async closeThread(id) { calls.push(["closeThread", id]); },
    close() { calls.push("close"); },
    onServerRequest(fn) { serverHandler = fn; },
    onClose(fn) { closeHandler = fn; },
    respond(id, result) { calls.push(["respond", id, result]); },
    respondError(id, code, message) {
      calls.push(["respondError", id, code, message]);
    },
    emitServerRequest(req) { return serverHandler(req); },
    emitClose() { closeHandler?.(); },
  };
}

export function makeSupervisor(overrides = {}) {
  const clock = overrides.clock ?? makeClock();
  const dir = overrides.dir ??
    fs.mkdtempSync(path.join(os.tmpdir(), "runtime-reg-"));
  const registry = overrides.registry ?? new RuntimeRegistry(dir, registryOptionsForHost());
  const journalEntries = overrides.journalEntries ?? [];
  const journal = overrides.journal ??
    { append: (e) => journalEntries.push(e) };
  const leaseClient = overrides.leaseClient ??
    makeLeaseClient(clock, overrides.lease ?? {});
  const child = overrides.child ?? makeChild(overrides.childOpts);
  const connection = overrides.connection ??
    makeConnection(overrides.connectionOpts);
  const childAdapter = overrides.childAdapter ?? {
    async createSuspended(spec) {
      child.spec = spec;
      return child;
    },
  };
  const supervisor = new RuntimeSupervisor({
    registry, leaseClient, childAdapter,
    connectionFactory: async () => connection,
    registrar: overrides.registrar ?? (async () => ({
      registrationId: "reg-sim-1", sessionGeneration: 7,
      registrationGeneration: 11 })),
    journal, now: clock.now, setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    sourceEnv: { PATH: "/usr/bin", SECRET_X: "must-not-ride" },
    // Stamped, reservation-bound observation: a bare
    // percent is unknown at the claim gate.
    quotaProvider: overrides.quotaProvider ?? (() => ({
      status: "available", percent: 80, leaseId: "lease-1",
      accountId: "acct-1", observedAtMs: clock.now(),
      validUntilMs: clock.now() + 90_000 })),
    approvalAuthorizer: overrides.approvalAuthorizer ?? null,
  });
  return { supervisor, registry, clock, dir, journalEntries,
    leaseClient, child, connection };
}
