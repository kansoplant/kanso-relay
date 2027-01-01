// Supervisor delivery through the existing composition path
// (PR #133 finding 2): this transport is the native seam the
// production Codex adapter/wrapper already drives, so a
// claimed message still goes claim -> admission -> journal
// intent -> one-shot SubmitPermit -> final permission ->
// inject_started -> submit -> rollout receipt -> evidence
// settlement -> ACK, all owned by the sidecar/composition.
// There is no alternate delivery engine and the supervisor's
// raw deliver() is never called by the production path; the
// only new piece is that sendIfLoaded writes turn/start on
// the supervisor's retained anchor connection (so approvals
// for the turn arrive on the broker's connection) instead of
// a one-shot helper proxy.
//
// Frame-write gate: the final-gate validUntilMs is capped to
// the 25s spawn grant, then rechecked — together with live
// claimability (lease/policy/anchor/guard via the wiring's
// gate callback) and duplicate commandId — synchronously at
// the actual frame write inside the connection. Expiry or
// revocation before the write is proven-not-submitted;
// expiry while servicing an already-started turn never
// aborts it. clientUserMessageId is the exact commandId, so
// the rollout receipt corroborates the same message.
import { Code, SeamError, UPSTREAM_PIN } from "../codex-b/contract.mjs";
import { spawnGrantValidUntilMs }
  from "../codex-seam/send-deadline.mjs";

const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;
const proven = (code) => new SeamError(code, { provenNotSubmitted: true });

export class OwnedDeliveryTransport {
  #getConnection; #getBinding; #rolloutReader; #gate;
  #now; #onTurnStarted; #onTurnSettled;
  #onSubmissionStarted; #onSubmissionAborted;
  #seenCommandIds = new Set();
  #inFlight = false;

  /**
   * getConnection() -> retained ProviderConnection (or null)
   * getBinding() -> {threadId, homeIdentity, workspaceCwd,
   *   model, policy, active} exact owned binding or null
   * rolloutReader: existing native observation surface
   *   (rolloutState/observeReceipt/verifyProcess/readThread)
   * gate() -> {ok} live claimability recheck at frame write
   */
  constructor({ getConnection, getBinding, rolloutReader = null,
    gate = () => ({ ok: true }), now = () => Date.now(),
    onTurnStarted = () => {}, onTurnSettled = () => {},
    onSubmissionStarted = () => {},
    onSubmissionAborted = () => {} }) {
    this.#getConnection = getConnection;
    this.#getBinding = getBinding;
    this.#rolloutReader = rolloutReader;
    this.#gate = gate;
    this.#now = now;
    this.#onTurnStarted = onTurnStarted;
    this.#onSubmissionStarted = onSubmissionStarted;
    this.#onSubmissionAborted = onSubmissionAborted;
    this.#onTurnSettled = onTurnSettled;
  }

  get available() {
    const binding = this.#getBinding();
    return Boolean(binding?.active && this.#getConnection() &&
      this.#rolloutReader);
  }

  describe() {
    if (!this.available) {
      return Object.freeze({ code: Code.NATIVE_UNAVAILABLE });
    }
    // Framing pin provenance only; nativeLinked stays false
    // until the Windows native child/transport qualification.
    return Object.freeze({
      repository: UPSTREAM_PIN.repository,
      revision: UPSTREAM_PIN.revision,
      features: UPSTREAM_PIN.features,
      nativeLinked: false,
      ownedConnection: true,
      relaycastBuildDependency: null,
      relaycastClientInstantiated: false,
    });
  }

  #requireBinding(homeIdentity, threadId = null) {
    const binding = this.#getBinding();
    if (!binding?.active || !this.#getConnection()) {
      throw proven(Code.NATIVE_UNAVAILABLE);
    }
    if (homeIdentity !== binding.homeIdentity ||
        (threadId !== null && threadId !== binding.threadId)) {
      throw proven(Code.THREAD_HOME_MISMATCH);
    }
    return binding;
  }

  async loadedThreads({ homeIdentity }) {
    const binding = this.#requireBinding(homeIdentity);
    const threadIds = await this.#getConnection().loadedThreads();
    return { homeIdentity: binding.homeIdentity, threadIds };
  }

  async readThread({ homeIdentity, threadId }) {
    const binding = this.#requireBinding(homeIdentity, threadId);
    const facts = this.#getConnection().threadFacts;
    if (facts?.threadId === threadId && facts.policy) {
      return {
        threadId, homeIdentity,
        workspaceCwd: facts.workspaceCwd,
        model: facts.model, policy: facts.policy,
      };
    }
    if (this.#rolloutReader?.readThread) {
      return this.#rolloutReader.readThread({ homeIdentity, threadId });
    }
    // Accepted facts from thread/start, labelled by the owned
    // launch ack in the registry — never an observed policy
    // the provider did not report. Without reported policy
    // the wrapper refuses policy mismatch, fail-closed.
    return {
      threadId, homeIdentity,
      workspaceCwd: binding.workspaceCwd,
      model: binding.model, policy: null,
    };
  }

  async verifyProcess({ homeIdentity, threadId }) {
    this.#requireBinding(homeIdentity, threadId);
    if (!this.#rolloutReader?.verifyProcess) {
      throw proven(Code.NATIVE_UNAVAILABLE);
    }
    // Exact-process env observation stays with the native
    // reader; configured values are never labelled verified.
    return this.#rolloutReader.verifyProcess({ homeIdentity, threadId });
  }

  async rolloutState({ homeIdentity, threadId }) {
    this.#requireBinding(homeIdentity, threadId);
    if (!this.#rolloutReader?.rolloutState) {
      throw proven(Code.NATIVE_UNAVAILABLE);
    }
    return this.#rolloutReader.rolloutState({ homeIdentity, threadId });
  }

  async observeReceipt(args) {
    // Receipt corroboration is the rollout reader's exact
    // same-message evidence; a mismatch stays in_doubt in the
    // wrapper/sidecar, never a guessed delivered here.
    if (!this.#rolloutReader?.observeReceipt) {
      throw new SeamError(Code.NATIVE_UNAVAILABLE,
        { provenNotSubmitted: false });
    }
    return this.#rolloutReader.observeReceipt(args);
  }

  async sendIfLoaded(args) {
    const binding = this.#requireBinding(args.homeIdentity, args.threadId);
    if (!isNonEmptyString(args.commandId) ||
        !isNonEmptyString(args.payload)) {
      throw proven(Code.INVALID_REGISTRATION);
    }
    if (this.#seenCommandIds.has(args.commandId)) {
      throw proven("duplicate_command_id");
    }
    if (this.#inFlight) throw proven(Code.BUSY);
    const grantValidUntilMs = spawnGrantValidUntilMs(
      args.validUntilMs, this.#now());
    if (grantValidUntilMs === null) {
      throw proven("delivery_grant_expired");
    }
    const connection = this.#getConnection();
    const loaded = await connection.loadedThreads();
    if (!loaded.includes(binding.threadId)) {
      // Ok(false) equivalent: no frame forwarded.
      throw proven(Code.THREAD_NOT_LOADED);
    }
    this.#inFlight = true;
    this.#seenCommandIds.add(args.commandId);
    connection.beginSubmission?.();
    let turnId = null;
    try {
      const started = await connection.turnStart({
        threadId: binding.threadId,
        text: args.payload,
        clientUserMessageId: args.commandId,
        grantValidUntilMs,
        // Actual frame-write gate, evaluated synchronously
        // inside the connection immediately before writing:
        // deadline + live lease/policy/anchor/guard state.
        beforeWrite: () =>
          this.#now() < grantValidUntilMs && this.#gate().ok === true,
      });
      if (started?.ok === false) {
        if (started.frameForwarded !== true ||
            started.explicitRefusal === true) {
          // Nothing was submitted: release the duplicate guard
          // so a fresh sidecar permit may retry this command.
          this.#seenCommandIds.delete(args.commandId);
          throw proven(started.code ?? "proven_not_submitted");
        }
        throw new SeamError(started.code ?? Code.SUBMIT_AMBIGUOUS,
          { provenNotSubmitted: false });
      }
      turnId = started?.turnId;
      if (!isNonEmptyString(turnId)) {
        throw new SeamError(Code.SUBMIT_AMBIGUOUS,
          { provenNotSubmitted: false });
      }
      // Broker learns the exact turn before buffered approval
      // requests flush onto it.
      this.#onTurnStarted(turnId);
      connection.releaseApprovalBuffer?.(turnId);
      // Service the turn to completion on the same connection;
      // grant expiry during servicing does not abort it.
      const done = await connection.waitTurnCompleted(turnId);
      return { submitted: true, turnId, status: done?.status ?? "unknown" };
    } catch (err) {
      if (err instanceof SeamError) throw err;
      if (err?.frameForwarded === false) {
        this.#seenCommandIds.delete(args.commandId);
        throw proven(err.code ?? "proven_not_submitted");
      }
      // Forwarded but unconfirmed: in_doubt, never resubmit.
      throw new SeamError(err?.code ?? Code.SUBMIT_AMBIGUOUS,
        { provenNotSubmitted: false });
    } finally {
      this.#inFlight = false;
      connection.endSubmission?.(turnId);
      if (turnId) this.#onTurnSettled(turnId);
    }
  }
}
