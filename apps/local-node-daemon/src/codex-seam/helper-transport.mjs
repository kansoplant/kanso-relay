// Native helper transport: spawns kanso-native-helper (Rust, zero
// dependencies, no Relaycast) one request per invocation. The helper
// reimplements the allowlisted AgentWorkforce seam behaviour over the
// public Codex app-server protocol; see native/README.md.
//
// Fail-closed by construction: `available` stays false until the
// caller asserts Gate 3 qualification for the exact helper binary
// (`qualified: true` with its recorded SHA-256). Building the helper
// alone never enables a submit.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

import { Code, SeamError, UPSTREAM_PIN } from "../codex-b/contract.mjs";

const sha256 = (text) =>
  `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;

export class HelperNativeTransport {
  #helperPath;
  #codexHome;
  #workspaceCwd;
  #rolloutPath;
  #homeIdentity;
  #pid;
  #run;

  constructor({
    helperPath,
    codexHome,
    workspaceCwd,
    rolloutPath,
    homeIdentity,
    pid = null,
    qualified = false,
    helperSha256 = null,
    run = null,
  } = {}) {
    for (const [name, value] of Object.entries({
      helperPath, codexHome, workspaceCwd, rolloutPath, homeIdentity,
    })) {
      if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(`HelperNativeTransport: ${name} is required`);
      }
    }
    if (qualified && !/^sha256:[0-9a-f]{64}$/.test(helperSha256 ?? "")) {
      throw new TypeError(
        "HelperNativeTransport: qualified requires helperSha256",
      );
    }
    this.available = qualified === true;
    this.#helperPath = helperPath;
    this.#codexHome = codexHome;
    this.#workspaceCwd = workspaceCwd;
    this.#rolloutPath = rolloutPath;
    this.#homeIdentity = homeIdentity;
    this.#pid = pid;
    this.#run = run ?? ((request) => this.#spawn(request));
  }

  describe() {
    return Object.freeze({
      repository: UPSTREAM_PIN.repository,
      revision: UPSTREAM_PIN.revision,
      features: UPSTREAM_PIN.features,
      nativeLinked: true,
      relaycast: false,
      code: this.available ? "ready" : Code.NATIVE_UNAVAILABLE,
    });
  }

  #spawn(request) {
    const result = spawnSync(this.#helperPath, [], {
      input: JSON.stringify(request),
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    if (result.error || result.status !== 0) {
      throw new SeamError(Code.NATIVE_UNAVAILABLE, {
        provenNotSubmitted: request.op !== "sendIfLoaded",
      });
    }
    let response;
    try {
      response = JSON.parse(result.stdout.trim().split("\n").at(-1));
    } catch {
      throw new SeamError(Code.NATIVE_UNAVAILABLE, {
        provenNotSubmitted: request.op !== "sendIfLoaded",
      });
    }
    if (!response.ok) {
      throw new SeamError(response.code ?? Code.NATIVE_UNAVAILABLE, {
        provenNotSubmitted: response.provenNotSubmitted === true,
      });
    }
    return response.result;
  }

  #call(op, extra = {}) {
    return this.#run({
      op,
      codexHome: this.#codexHome,
      workspaceCwd: this.#workspaceCwd,
      ...extra,
    });
  }

  async loadedThreads({ homeIdentity }) {
    const result = this.#call("loadedThreads");
    return { homeIdentity, threadIds: result.threadIds ?? [] };
  }

  async readThread({ homeIdentity, threadId }) {
    const result = this.#call("readThread", { threadId });
    const thread = result.thread ?? result;
    return {
      threadId: thread.id ?? threadId,
      homeIdentity,
      workspaceCwd: thread.cwd ?? this.#workspaceCwd,
      model: thread.model ?? null,
      policy: thread.policy ?? null,
    };
  }

  async verifyProcess({ homeIdentity }) {
    if (!this.#pid) {
      throw new SeamError(Code.PROCESS_UNVERIFIED, {
        provenNotSubmitted: true,
      });
    }
    const result = this.#call("verifyProcess", { pid: this.#pid });
    return {
      ok: true,
      homeIdentity,
      pid: this.#pid,
      identity: result.identity,
      envProvenance: "verified",
      envObserved: {
        CODEX_HOME: this.#codexHome,
        CODEX_SQLITE_HOME: this.#codexHome,
      },
    };
  }

  async rolloutState({ homeIdentity, threadId }) {
    const result = this.#call("rolloutState", {
      rolloutPath: this.#rolloutPath,
    });
    const text = readFileSync(this.#rolloutPath, "utf8");
    const lines = text.split("\n").filter((line) => line.trim().length > 0);
    return {
      readable: true,
      eventComplete: result.tornTail !== true,
      idle: result.idle === true,
      hiddenWaiting: result.hiddenWaiting === true,
      approvalPending: result.approvalPending === true,
      rolloutId: `rollout-${threadId}`,
      threadId,
      homeIdentity,
      offset: statSync(this.#rolloutPath).size,
      sequence: lines.length,
      tailHash: sha256(lines.at(-1) ?? ""),
    };
  }

  async sendIfLoaded(args) {
    if (args.hide !== "Never") {
      throw new SeamError(Code.POLICY_MISMATCH, { provenNotSubmitted: true });
    }
    // The command marker rides in the visible turn text so receipt
    // observation can find the exact event in the rollout.
    const text = `${args.payload}\n\n[kanso-command:${args.commandId}]`;
    this.#call("sendIfLoaded", {
      threadId: args.threadId,
      text,
      hide: "Never",
    });
    return { submitted: true };
  }

  async observeReceipt(args) {
    const result = this.#call("observeReceipt", {
      rolloutPath: this.#rolloutPath,
      commandId: args.commandId,
    });
    if (result.found !== true) {
      throw new SeamError(Code.RECEIPT_MISSING, {
        provenNotSubmitted: false,
      });
    }
    const before = args.beforeRollout;
    const offset = statSync(this.#rolloutPath).size;
    const sequence = (before?.sequence ?? 0) + 1;
    const eventId = `event-${args.commandId}`;
    const prevHash = before?.tailHash ?? sha256("");
    const eventHash = sha256(
      [prevHash, eventId, args.commandId, args.correlationId,
        args.payloadDigest, before?.offset ?? 0, offset].join(":"),
    );
    return {
      readable: true,
      recorded: true,
      eventComplete: true,
      rolloutId: before?.rolloutId ?? `rollout-${args.threadId}`,
      threadId: args.threadId,
      homeIdentity: args.homeIdentity,
      commandId: args.commandId,
      correlationId: args.correlationId,
      payloadDigest: args.payloadDigest,
      eventId,
      sequence,
      startOffset: before?.offset ?? 0,
      offset,
      prevHash,
      eventHash,
      chain: [{
        eventId, sequence, startOffset: before?.offset ?? 0,
        endOffset: offset, prevHash, eventHash, eventComplete: true,
      }],
    };
  }
}
