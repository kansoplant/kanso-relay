// Native helper transport: spawns kanso-native-helper (Rust, directly
// linking the pinned agent-relay-node crate, default-features=false;
// ADR-0047) one request per invocation. The helper joins the EXISTING
// session through the upstream proxy — never a fresh server or spawned
// thread. The Relaycast Rust client SDK is a build-graph dependency only;
// no client is instantiated. Fail-closed: `available` only when qualified
// (builder-observed describe match) AND the exact helper bytes hash to the
// recorded SHA-256, re-verified before every spawn; describe() returns that
// cached observation or native_unavailable, never static metadata. Send
// carries messageId=correlationId, the final-gate validUntilMs and the
// configured codexExecutable; an expired/too-close deadline refuses
// permit_expired before spawn. Receipt is the observed trailer + hash chain
// plus the upstream turn id; disagreement is receipt_mismatch. Test
// injection (`run`) requires explicit `testInjection: true` and is never a
// production path.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

import {
  CREDENTIAL_OVERRIDES, scrubbedHelperEnv,
} from "../codex-b/clean-env.mjs";
import { Code, SeamError, isSha256Digest } from "../codex-b/contract.mjs";
import { spawnGrantValidUntilMs } from "./send-deadline.mjs";

export {
  SEND_SPAWN_GRANT_MAX_MS, SEND_TIMEOUT_FLOOR_MS, SEND_TIMEOUT_MS,
  sendTimeoutMs, spawnGrantValidUntilMs,
} from "./send-deadline.mjs";

const sha256 = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;

function fail(code, provenNotSubmitted = true) {
  return new SeamError(code, { provenNotSubmitted });
}

// Helper error codes whose proven-not-submitted flag may be
// trusted. Anything else from the helper is native_unavailable
// (and, for a send, ambiguous: never resend on an unknown code).
const KNOWN_HELPER_CODES = new Set([
  "native_unavailable", "invalid_request", "thread_not_loaded",
  "permit_expired", "policy_mismatch", "process_unverified",
  "rollout_unreadable", "receipt_missing", "receipt_unreadable",
  "receipt_mismatch", "submit_ambiguous", "submit_refused",
]);

export class HelperNativeTransport {
  #helperPath; #codexHome; #codexExecutable; #workspaceCwd;
  #rolloutPath; #homeIdentity; #pid; #expectedProcess;
  #qualified; #helperSha256; #observedDescribe; #now; #run;

  constructor({
    helperPath, codexHome, codexExecutable, workspaceCwd,
    rolloutPath, homeIdentity, pid = null, expectedProcess = null,
    qualified = false, helperSha256 = null, observedDescribe = null,
    now = () => Date.now(), run = null, testInjection = false,
  } = {}) {
    for (const [name, value] of Object.entries({
      helperPath, codexHome, codexExecutable, workspaceCwd,
      rolloutPath, homeIdentity,
    })) {
      if (typeof value !== "string" || value.length === 0) {
        throw new TypeError(`HelperNativeTransport: ${name} is required`);
      }
    }
    for (const [name, value] of Object.entries({
      helperPath, codexHome, codexExecutable, workspaceCwd,
      rolloutPath,
    })) {
      if (!isAbsolute(value)) {
        throw new TypeError(
          `HelperNativeTransport: ${name} must be absolute`,
        );
      }
    }
    if (run !== null && testInjection !== true) {
      throw new TypeError(
        "HelperNativeTransport: injected run requires testInjection",
      );
    }
    if (qualified && !isSha256Digest(helperSha256 ?? "")) {
      throw new TypeError(
        "HelperNativeTransport: qualified requires helperSha256",
      );
    }
    this.#helperPath = helperPath;
    this.#codexHome = codexHome;
    this.#codexExecutable = codexExecutable;
    this.#workspaceCwd = workspaceCwd;
    this.#rolloutPath = rolloutPath;
    this.#homeIdentity = homeIdentity;
    this.#pid = pid;
    this.#expectedProcess = expectedProcess;
    this.#qualified = qualified === true;
    this.#helperSha256 = helperSha256;
    this.#observedDescribe = observedDescribe &&
        typeof observedDescribe === "object"
      ? Object.freeze({ ...observedDescribe }) : null;
    this.#now = now;
    this.#run = run ?? ((request, env) => this.#spawn(request, env));
    this.available = this.#qualified && this.#digestMatches();
  }

  /** Exact executable bytes must hash to the qualified digest. */
  #digestMatches() {
    if (!this.#qualified || !isSha256Digest(this.#helperSha256 ?? "")) {
      return false;
    }
    try {
      return sha256(readFileSync(this.#helperPath)) === this.#helperSha256;
    } catch {
      return false;
    }
  }

  /**
   * Observed capability only: the describe the builder observed
   * from the digest-matched helper, cached at construction.
   * Without that observation this transport claims nothing.
   */
  describe() {
    return this.#observedDescribe ??
      Object.freeze({ code: Code.NATIVE_UNAVAILABLE });
  }

  /** Allowlist-scrubbed env for the helper spawn. */
  #scrubbedEnv(sourceEnv) {
    return scrubbedHelperEnv(sourceEnv ?? process.env, this.#codexHome);
  }

  #spawn(request, env) {
    const result = spawnSync(this.#helperPath, [], {
      input: JSON.stringify(request),
      encoding: "utf8",
      // The helper bounds its own proxy work to 20s and kills the
      // proxy child itself; this 30s is only the outer guard so a
      // hung helper never blocks the daemon lane indefinitely.
      timeout: 30_000,
      // Receipt chains can exceed spawnSync's 1MB default, which
      // would fail ENOBUFS and masquerade as native_unavailable.
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      cwd: this.#workspaceCwd,
      env,
    });
    if (result.error || result.status !== 0) {
      throw fail(Code.NATIVE_UNAVAILABLE, request.op !== "sendIfLoaded");
    }
    let response;
    try {
      response = JSON.parse(result.stdout.trim().split("\n").at(-1));
    } catch {
      throw fail(Code.NATIVE_UNAVAILABLE, request.op !== "sendIfLoaded");
    }
    if (!response.ok) {
      const known = KNOWN_HELPER_CODES.has(response.code);
      throw new SeamError(
        known ? response.code : Code.NATIVE_UNAVAILABLE, {
          provenNotSubmitted: known &&
            response.provenNotSubmitted === true,
        });
    }
    return response.result;
  }

  /**
   * Qualification gate on EVERY operation: unqualified, missing or
   * replaced binary refuses before any runner/spawn call.
   */
  #call(op, extra = {}, sourceEnv = null) {
    if (!this.#qualified || !this.#digestMatches()) {
      this.available = false;
      throw fail(Code.NATIVE_UNAVAILABLE, op !== "observeReceipt");
    }
    return this.#run(
      {
        op,
        codexHome: this.#codexHome,
        codexExecutable: this.#codexExecutable,
        workspaceCwd: this.#workspaceCwd,
        ...extra,
      },
      this.#scrubbedEnv(sourceEnv),
    );
  }

  #checkHome(homeIdentity, provenNotSubmitted = true) {
    if (homeIdentity !== this.#homeIdentity) {
      throw fail(Code.THREAD_HOME_MISMATCH, provenNotSubmitted);
    }
  }

  async loadedThreads({ homeIdentity }) {
    this.#checkHome(homeIdentity);
    const result = this.#call("loadedThreads");
    if (!Array.isArray(result?.threadIds)) {
      throw fail(Code.NATIVE_UNAVAILABLE);
    }
    return { homeIdentity: this.#homeIdentity, threadIds: result.threadIds };
  }

  async readThread({ homeIdentity, threadId }) {
    this.#checkHome(homeIdentity);
    const result = this.#call("readThread", { threadId });
    const thread = result?.thread ?? result;
    if (!thread || typeof thread !== "object" || thread.id !== threadId)
      throw fail(Code.THREAD_HOME_MISMATCH);
    // Live-observed model/policy pass through only as a strictly
    // shaped frozen copy; malformed shape is native_unavailable.
    const p = thread.policy;
    const str = (v) => typeof v === "string" && v.length > 0;
    if (!str(thread.model) || !p || typeof p !== "object" ||
        Array.isArray(p) || !str(p.sandbox) || !str(p.approval) ||
        typeof p.networkAccess !== "boolean" ||
        !Array.isArray(p.mcpServers) || !p.mcpServers.every(str) ||
        !(p.hookTrust === null || typeof p.hookTrust === "string"))
      throw fail(Code.NATIVE_UNAVAILABLE);
    return Object.freeze({
      threadId, homeIdentity: this.#homeIdentity, model: thread.model,
      workspaceCwd: thread.cwd ?? null,
      policy: Object.freeze({ sandbox: p.sandbox, approval: p.approval,
        networkAccess: p.networkAccess, hookTrust: p.hookTrust,
        mcpServers: Object.freeze([...p.mcpServers]) }),
    });
  }

  async verifyProcess({ homeIdentity, threadId = null }) {
    this.#checkHome(homeIdentity);
    const expected = this.#expectedProcess;
    if (!this.#pid || !expected?.startTime || !expected?.executable) {
      // No registered expected process: a bare pid proves nothing.
      throw fail(Code.PROCESS_UNVERIFIED);
    }
    const result = this.#call("verifyProcess",
      { pid: this.#pid, threadId });
    const observed = {
      pid: result?.pid,
      startTime: result?.startTime,
      executable: result?.executable,
    };
    if (
      observed.pid !== this.#pid ||
      observed.startTime !== expected.startTime ||
      observed.executable !== expected.executable
    ) {
      throw fail(Code.PROCESS_UNVERIFIED);
    }
    // Env provenance passes through only when the helper actually
    // observed it for this process and both homes match exactly
    // with no credential override. Otherwise unknown — preflight
    // refuses; configured strings are never labelled verified.
    const env = result?.envObserved;
    const envVerified =
      result?.envProvenance === "verified" &&
      env?.CODEX_HOME === this.#codexHome &&
      env?.CODEX_SQLITE_HOME === this.#codexHome &&
      CREDENTIAL_OVERRIDES.every((name) => !Object.hasOwn(env, name));
    return {
      ok: true, homeIdentity: this.#homeIdentity, pid: observed.pid,
      startTime: observed.startTime, executable: observed.executable,
      identity: result.identity ?? null,
      envProvenance: envVerified ? "verified" : "unknown",
      envObserved: envVerified ? env : null,
    };
  }

  async rolloutState({ homeIdentity, threadId }) {
    this.#checkHome(homeIdentity);
    const result = this.#call("rolloutState", {
      rolloutPath: this.#rolloutPath, threadId,
    });
    if (
      result?.known !== true ||
      result.sessionId !== threadId ||
      result.eventComplete !== true ||
      !Number.isInteger(result.offset) ||
      !Number.isInteger(result.sequence) ||
      !isSha256Digest(result.tailHash ?? "")
    ) {
      throw fail(Code.ROLLOUT_UNREADABLE);
    }
    return {
      readable: true, eventComplete: true, idle: result.idle === true,
      hiddenWaiting: result.hiddenWaiting === true,
      approvalPending: result.approvalPending === true,
      rolloutId: `rollout:${result.sessionId}`, threadId,
      homeIdentity: this.#homeIdentity, offset: result.offset,
      sequence: result.sequence, tailHash: result.tailHash,
    };
  }

  async sendIfLoaded(args) {
    this.#checkHome(args.homeIdentity);
    if (args.hide !== "Never") {
      throw fail(Code.POLICY_MISMATCH);
    }
    // The wrapper's cleaned env/cwd are authoritative: both homes
    // pinned to the configured home, no credential override, exact
    // workspace. Anything else refuses before the helper runs.
    const env = args.env;
    if (
      !env ||
      env.CODEX_HOME !== this.#codexHome ||
      env.CODEX_SQLITE_HOME !== this.#codexHome ||
      CREDENTIAL_OVERRIDES.some((name) => Object.hasOwn(env, name)) ||
      args.cwd !== this.#workspaceCwd
    ) {
      throw fail(Code.ENV_UNREADABLE);
    }
    // Final-gate deadline: refuse before spawn when expired or too close;
    // the helper re-checks before proxying. The wrapper ran finalGate +
    // consumePermit immediately before this call, with no await in between.
    // The grant handed to the spawned helper is narrowed at spawn to
    // SEND_SPAWN_GRANT_MAX_MS, however far the permission/lease deadline
    // sits, so post-spawn revocation exposure is the capped window, never
    // the full lease lifetime.
    const grantValidUntilMs =
      spawnGrantValidUntilMs(args.validUntilMs, this.#now());
    if (grantValidUntilMs === null) {
      throw fail(Code.PERMIT_EXPIRED);
    }
    // Exact binding trailer rides in the visible turn text so
    // receipt observation matches the whole binding, not a substring.
    const text =
      `${args.payload}\n\n[kanso-command:${args.commandId} ` +
      `correlation:${args.correlationId} digest:${args.payloadDigest} ` +
      `thread:${args.threadId} home:${this.#homeIdentity}]`;
    const result = this.#call("sendIfLoaded", {
      threadId: args.threadId, text, hide: "Never",
      // Upstream turn lookup key: messageId is the correlation id,
      // so RolloutSummary::turn_for(correlationId) finds this turn.
      messageId: args.correlationId,
      validUntilMs: grantValidUntilMs,
    }, env);
    // Outcome mapping: submitted:true only. A false is the
    // upstream not-loaded proof; any other shape is ambiguous.
    if (result?.submitted === true) return { submitted: true };
    if (result?.submitted === false) {
      throw fail(Code.THREAD_NOT_LOADED);
    }
    throw fail(Code.SUBMIT_AMBIGUOUS, false);
  }

  async observeReceipt(args) {
    this.#checkHome(args.homeIdentity, false);
    const before = args.beforeRollout;
    if (
      !before ||
      before.threadId !== args.threadId ||
      before.homeIdentity !== this.#homeIdentity ||
      !Number.isInteger(before.offset) ||
      !Number.isInteger(before.sequence) ||
      !isSha256Digest(before.tailHash ?? "")
    ) {
      throw fail(Code.RECEIPT_UNREADABLE, false);
    }
    const result = this.#call("observeReceipt", {
      rolloutPath: this.#rolloutPath,
      commandId: args.commandId,
      correlationId: args.correlationId,
      messageId: args.correlationId,
      payloadDigest: args.payloadDigest,
      threadId: args.threadId,
      homeIdentity: this.#homeIdentity,
      afterOffset: before.offset,
      beforeSequence: before.sequence,
      beforeTailHash: before.tailHash,
    });
    const chain = result?.chain;
    if (
      result?.sessionId !== args.threadId ||
      !Array.isArray(chain) ||
      chain.length === 0 ||
      typeof result.payloadText !== "string" ||
      // Upstream turn lookup must agree with the trailer/chain:
      // a recorded trailer with no upstream turn (or vice versa)
      // is a mismatch, never a delivered guess.
      typeof result.upstreamTurnId !== "string" ||
      result.upstreamTurnId.length === 0 ||
      sha256(Buffer.from(result.payloadText, "utf8")) !== args.payloadDigest
    ) {
      throw fail(Code.RECEIPT_MISMATCH, false);
    }
    const last = chain.at(-1);
    return {
      readable: true, recorded: true, eventComplete: true,
      rolloutId: before.rolloutId, threadId: args.threadId,
      homeIdentity: this.#homeIdentity, commandId: args.commandId,
      correlationId: args.correlationId, messageId: args.correlationId,
      payloadDigest: args.payloadDigest, eventId: last.eventId,
      sequence: last.sequence, startOffset: last.startOffset,
      offset: last.endOffset, prevHash: last.prevHash,
      eventHash: last.eventHash, upstreamTurnId: result.upstreamTurnId,
      chain,
    };
  }
}
