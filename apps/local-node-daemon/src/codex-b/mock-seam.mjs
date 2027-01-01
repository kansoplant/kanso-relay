// In-memory mock of the Codex B seam port. For unit tests and a
// future qualification harness only: it talks to no Codex process,
// no upstream library and no network, and it holds no credential.
// There is deliberately no journal/admission mock: the wrapper is
// observation-only and the sidecar owns that lifecycle. Script
// behaviour through the options object; every call is recorded in
// `calls` in order.
import { createHash } from "node:crypto";
import { SeamError } from "./contract.mjs";

export function sha256Digest(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export function makeRegistration(overrides = {}) {
  return {
    recipientId: "agent-codex-1",
    generation: 1,
    provider: "codex",
    threadId: "thread-1",
    homeBareName: ".codex-2",
    homeIdentity: "home-hash-2",
    homeRealPath: "/local/homes/.codex-2",
    workspaceCwd: "/local/workspace/project",
    poolLease: { leaseId: "lease-1", epoch: 1, expiresAt: Date.now() + 60_000 },
    model: "model-a",
    allowedModels: ["model-a"],
    policy: {
      sandbox: "readOnly",
      approval: "on-request",
      networkAccess: false,
      mcpServers: [],
      hookTrust: "trusted",
    },
    ...overrides,
  };
}

export function makeDelivery(overrides = {}) {
  const payload = overrides.payload ?? "simulated payload";
  return {
    messageId: "msg-1",
    attemptId: "attempt-1",
    commandId: "cmd-1",
    correlationId: "corr-1",
    evidenceId: "ev-1",
    recipientId: "agent-codex-1",
    generation: 1,
    payload,
    payloadDigest: sha256Digest(payload),
    ...overrides,
  };
}

/** Exact rollout snapshot with integrity fields, as the seam reports. */
export function makeRolloutSnapshot(overrides = {}) {
  return {
    readable: true,
    eventComplete: true,
    idle: true,
    hiddenWaiting: false,
    rolloutId: "rollout-thread-1",
    threadId: "thread-1",
    homeIdentity: "home-hash-2",
    offset: 100,
    sequence: 7,
    tailHash: sha256Digest("rollout-thread-1:100:7"),
    ...overrides,
  };
}

/**
 * Exact receipt event chained from a pre-submit snapshot: one chain
 * entry, contiguous offset/sequence, prevHash = snapshot tailHash.
 */
export function makeReceipt({
  registration = makeRegistration(),
  delivery = makeDelivery(),
  before = makeRolloutSnapshot(),
  overrides = {},
} = {}) {
  const startOffset = before.offset;
  const offset = startOffset + 10;
  const sequence = before.sequence + 1;
  const eventId = `event-${delivery.commandId}`;
  const prevHash = before.tailHash;
  const eventHash = sha256Digest(
    [prevHash, eventId, delivery.commandId, delivery.correlationId,
      delivery.payloadDigest, startOffset, offset].join(":"),
  );
  return {
    readable: true,
    recorded: true,
    eventComplete: true,
    rolloutId: before.rolloutId,
    threadId: registration.threadId,
    homeIdentity: registration.homeIdentity,
    commandId: delivery.commandId,
    correlationId: delivery.correlationId,
    payloadDigest: delivery.payloadDigest,
    eventId,
    upstreamTurnId: `turn-${delivery.commandId}`,
    sequence,
    startOffset,
    offset,
    prevHash,
    eventHash,
    chain: [{
      eventId, sequence, startOffset, endOffset: offset, prevHash, eventHash,
      eventComplete: true,
    }],
    ...overrides,
  };
}

export class MockCodexSeam {
  calls = [];
  activeSends = 0;
  maxActiveSends = 0;
  #options;
  #snapshot;
  #lastReceipt = null;

  constructor(options = {}) {
    this.#options = options;
    this.#snapshot = makeRolloutSnapshot(options.snapshot);
  }

  #record(name, args) {
    this.calls.push({ name, args });
  }

  async loadedThreads({ homeIdentity }) {
    this.#record("loadedThreads", { homeIdentity });
    return (
      this.#options.loaded ?? { homeIdentity, threadIds: ["thread-1"] }
    );
  }

  async readThread({ homeIdentity, threadId }) {
    this.#record("readThread", { homeIdentity, threadId });
    const registration = this.#options.registration ?? makeRegistration();
    return (
      this.#options.thread ?? {
        threadId,
        homeIdentity,
        workspaceCwd: registration.workspaceCwd,
        model: registration.model,
        policy: registration.policy,
      }
    );
  }

  async verifyProcess({ homeIdentity, threadId }) {
    this.#record("verifyProcess", { homeIdentity, threadId });
    const registration = this.#options.registration ?? makeRegistration();
    return (
      this.#options.process ?? {
        ok: true,
        homeIdentity,
        pid: 4242,
        startTime: "2026-12-29T00:00:00Z",
        executable: "codex",
        // Positive env provenance for the exact process (W-A3):
        // unknown/missing provenance must refuse, never pass.
        envProvenance: "verified",
        envObserved: {
          CODEX_HOME: registration.homeRealPath,
          CODEX_SQLITE_HOME: registration.homeRealPath,
        },
      }
    );
  }

  async rolloutState({ homeIdentity, threadId }) {
    this.#record("rolloutState", { homeIdentity, threadId });
    if (this.#options.rolloutError) throw this.#options.rolloutError;
    const scripted =
      typeof this.#options.rollout === "function"
        ? this.#options.rollout(this.calls.length)
        : this.#options.rollout;
    // Scripted fields merge over the live snapshot, so a test can
    // flip idle/readable or break one integrity field at a time.
    return { ...this.#snapshot, ...(scripted ?? {}) };
  }

  async sendIfLoaded(args) {
    this.#record("sendIfLoaded", args);
    this.activeSends += 1;
    this.maxActiveSends = Math.max(this.maxActiveSends, this.activeSends);
    try {
      if (this.#options.sendGate) await this.#options.sendGate;
      if (this.#options.sendError) throw this.#options.sendError;
      const delivery = {
        commandId: args.commandId,
        correlationId: args.correlationId,
        payloadDigest: args.payloadDigest,
      };
      const registration = {
        threadId: args.threadId,
        homeIdentity: args.homeIdentity,
      };
      this.#lastReceipt = makeReceipt({
        registration,
        delivery,
        before: this.#snapshot,
      });
      this.#snapshot = {
        ...this.#snapshot,
        offset: this.#lastReceipt.offset,
        sequence: this.#lastReceipt.sequence,
        tailHash: this.#lastReceipt.eventHash,
      };
      return { submitted: true };
    } finally {
      this.activeSends -= 1;
    }
  }

  async observeReceipt(args) {
    this.#record("observeReceipt", args);
    if (this.#options.receiptError) throw this.#options.receiptError;
    if (Object.hasOwn(this.#options, "receipt")) return this.#options.receipt;
    if (this.#lastReceipt?.commandId === args.commandId) {
      return this.#lastReceipt;
    }
    return makeReceipt({
      registration: { threadId: args.threadId, homeIdentity: args.homeIdentity },
      delivery: {
        commandId: args.commandId,
        correlationId: args.correlationId,
        payloadDigest: args.payloadDigest,
      },
      before: args.beforeRollout,
    });
  }
}

export { SeamError };
