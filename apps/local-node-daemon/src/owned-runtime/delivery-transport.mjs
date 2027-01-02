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
import { Code, SeamError } from "../codex-b/contract.mjs";
import { spawnGrantValidUntilMs }
  from "../codex-seam/send-deadline.mjs";

const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;
const proven = (code) => new SeamError(code, { provenNotSubmitted: true });

export class OwnedDeliveryTransport {
  #getConnection; #getBinding; #rolloutReader; #gate;
  #now; #onTurnStarted; #onTurnSettled;
  #onSubmissionStarted; #onSubmissionAborted;
  #onSubmissionAmbiguous;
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
    onSubmissionAborted = () => {},
    onSubmissionAmbiguous = () => {} }) {
    this.#getConnection = getConnection;
    this.#getBinding = getBinding;
    this.#rolloutReader = rolloutReader;
    this.#gate = gate;
    this.#now = now;
    this.#onTurnStarted = onTurnStarted;
    this.#onSubmissionStarted = onSubmissionStarted;
    this.#onSubmissionAborted = onSubmissionAborted;
    this.#onSubmissionAmbiguous = onSubmissionAmbiguous;
    this.#onTurnSettled = onTurnSettled;
  }

  get available() {
    const binding = this.#getBinding();
    // A rollout reader that has not observed a qualifying
    // helper describe reports available:false and blocks claim
    // until qualification completes (finding 10).
    return Boolean(binding?.active && this.#getConnection() &&
      this.#rolloutReader &&
      this.#rolloutReader.available !== false);
  }

  describe() {
    if (!this.available) {
      return Object.freeze({ code: Code.NATIVE_UNAVAILABLE });
    }
    // Observed helper describe only; no static pin metadata is
    // dressed as an observation of the selected artifact.
    const observed = this.#rolloutReader.describe?.();
    if (!observed || observed.nativeLinked !== true ||
        typeof observed.repository !== "string" ||
        typeof observed.revision !== "string") {
      return Object.freeze({ code: Code.NATIVE_UNAVAILABLE });
    }
    return Object.freeze({ ...observed, ownedConnection: true });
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
    this.#requireBinding(homeIdentity, threadId);
    const facts = this.#getConnection().threadFacts;
    if (facts?.threadId === threadId && facts.policy) {
      // Provider-reported effective facts from thread/start
      // validation; never the configured request.
      return {
        threadId, homeIdentity,
        workspaceCwd: facts.workspaceCwd,
        model: facts.model, policy: facts.policy,
      };
    }
    if (this.#rolloutReader?.readThread) {
      const observed = await this.#rolloutReader.readThread(
        { homeIdentity, threadId });
      if (observed?.threadId !== threadId ||
          observed?.homeIdentity !== homeIdentity) {
        throw proven(Code.THREAD_HOME_MISMATCH);
      }
      // Null model/policy stay null: preflight blocks honestly
      // instead of passing on configured values.
      return observed;
    }
    throw proven(Code.NATIVE_UNAVAILABLE);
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
    // Broker submission window opens with the connection's
    // approval buffer; both close on the exact turn or abort.
    // The exact composition commandId rides every callback
    // so the wiring can bind this attempt to the durable
    // account-group barrier (P1-R2-2), including while the
    // submission is still in flight before any turnId.
    this.#onSubmissionStarted({ commandId: args.commandId });
    connection.beginSubmission?.();
    let turnId = null;
    // proven | ambiguous | submitted: only a proven outcome
    // may clear the attempt; forwarded/ambiguous is
    // reported to the wiring before this call settles.
    let outcome = "proven";
    let ambiguousCode = null;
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
        outcome = "ambiguous";
        ambiguousCode = started.code ?? Code.SUBMIT_AMBIGUOUS;
        throw new SeamError(ambiguousCode,
          { provenNotSubmitted: false });
      }
      turnId = started?.turnId;
      if (!isNonEmptyString(turnId)) {
        outcome = "ambiguous";
        ambiguousCode = Code.SUBMIT_AMBIGUOUS;
        throw new SeamError(ambiguousCode,
          { provenNotSubmitted: false });
      }
      // Broker learns the exact turn before buffered approval
      // requests flush onto it.
      this.#onTurnStarted(turnId, { commandId: args.commandId });
      connection.releaseApprovalBuffer?.(turnId);
      // Service the turn to completion on the same connection;
      // grant expiry during servicing does not abort it.
      const done = await connection.waitTurnCompleted(turnId);
      outcome = "submitted";
      return { submitted: true, turnId, status: done?.status ?? "unknown" };
    } catch (err) {
      if (err instanceof SeamError) {
        if (err.provenNotSubmitted === false) {
          outcome = "ambiguous";
          ambiguousCode = err.code ?? Code.SUBMIT_AMBIGUOUS;
        }
        throw err;
      }
      if (err?.frameForwarded === false) {
        this.#seenCommandIds.delete(args.commandId);
        throw proven(err.code ?? "proven_not_submitted");
      }
      // Forwarded but unconfirmed: in_doubt, never resubmit.
      outcome = "ambiguous";
      ambiguousCode = err?.code ?? Code.SUBMIT_AMBIGUOUS;
      throw new SeamError(ambiguousCode,
        { provenNotSubmitted: false });
    } finally {
      this.#inFlight = false;
      connection.endSubmission?.(turnId);
      if (outcome === "ambiguous") {
        // Barrier binding happens in the wiring before the
        // composition settles this attempt; a callback
        // failure must not reclassify the outcome (the
        // wiring retries at runOnce/settlement).
        try {
          this.#onSubmissionAmbiguous({
            commandId: args.commandId,
            code: ambiguousCode ?? Code.SUBMIT_AMBIGUOUS,
            turnId });
        } catch { /* outcome stays ambiguous */ }
      }
      if (turnId) {
        this.#onTurnSettled(turnId,
          { commandId: args.commandId, outcome });
      } else {
        this.#onSubmissionAborted(
          outcome === "ambiguous"
            ? ambiguousCode ?? Code.SUBMIT_AMBIGUOUS
            : "turn_not_started",
          { commandId: args.commandId, outcome,
            provenNotSubmitted: outcome === "proven" });
      }
    }
  }
}
