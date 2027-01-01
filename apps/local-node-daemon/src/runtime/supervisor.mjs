// Supervisor core (plan v0.5 §2/§4/§5/§6): one serial owned
// session per agent binding. Launch order is durable at every
// step — spawn_intent -> lease -> suspended child in Job ->
// creation receipt persisted -> resume -> prove owned server ->
// one thread/start (no turn) -> loaded check -> registration
// (server generations stored verbatim) -> active/claimable.
// Retirement order: stop claims -> fence in-flight -> close
// thread -> terminate tree -> verify exit -> release lease.
// Control connection contract (provision team wires the pinned
// framing to the child's private endpoint; tests simulate):
//   proveOwnedChild(child) -> {owned:true}
//   loadedThreads() -> [threadId]
//   threadStart({requested}) -> {threadId}   (exactly once)
//   turnStart({threadId, text, grantValidUntilMs})
//     -> {turnId} | {ok:false, frameForwarded:false} (Ok(false))
//   waitTurnCompleted(turnId) -> {status}
//   closeThread(threadId), close(), onServerRequest(fn),
//   onClose(fn), respond(id,result), respondError(id,code,msg)
import { hashOfJson } from "../launcher/evidence.mjs";
import { RuntimeCode, RuntimeError, fail, isNonEmptyString }
  from "./errors.mjs";
import {
  LifecycleState as S, createLaunchRecord, transitionRecord,
  validateRequested, isClaimableState,
} from "./lifecycle.mjs";
import { buildOwnedLaunchAck, providerThreadRefHash }
  from "./proof.mjs";
import { LeaseOwnership } from "./lease.mjs";
import {
  assertChildAdapter, assertSuspendedInJob, buildSpawnSpec,
  createDefaultChildAdapter,
} from "./child-adapter.mjs";
import { ApprovalBroker } from "./approval-broker.mjs";
import {
  SerialDeliveryQueue, classifyDeliveryOutcome, DeliveryOutcome,
  issueDeliveryGrant,
} from "./delivery.mjs";
import { buildStatusView } from "./status-view.mjs";

export class RuntimeSupervisor {
  #registry; #leaseClient; #childAdapter; #connectionFactory;
  #registrar; #journal; #now; #setTimer; #clearTimer;
  #sourceEnv; #spawnArgs; #quotaProvider;
  #record = null; #child = null; #connection = null;
  #lease = null; #broker = null;
  #claimsStopped = true; #anchorAlive = false;
  #inFlightTurnId = null;
  #queue = new SerialDeliveryQueue();
  events = []; // ordered retirement/settlement evidence (codes only)

  constructor({ registry, leaseClient, childAdapter = null,
    connectionFactory, registrar, journal,
    now = () => Date.now(), setTimer = setTimeout,
    clearTimer = clearTimeout, sourceEnv = process.env,
    spawnArgs = ["app-server"], quotaProvider = () => null }) {
    if (!registry || !connectionFactory || !registrar ||
        !journal?.append) {
      fail(RuntimeCode.INVALID_REQUESTED, "supervisor_deps");
    }
    this.#registry = registry;
    this.#leaseClient = leaseClient;
    // Default production path fails closed (no native adapter).
    this.#childAdapter = assertChildAdapter(
      childAdapter ?? createDefaultChildAdapter());
    this.#connectionFactory = connectionFactory;
    this.#registrar = registrar;
    this.#journal = journal;
    this.#now = now; this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
    this.#sourceEnv = sourceEnv; this.#spawnArgs = spawnArgs;
    this.#quotaProvider = quotaProvider;
  }

  get record() { return this.#record; }
  get broker() { return this.#broker; }

  #persist(record) {
    this.#record = this.#registry.saveLaunch(record, this.#now());
    return this.#record;
  }

  #advance(to, patch = {}) {
    return this.#persist(
      transitionRecord(this.#record, to, patch, this.#now()));
  }

  async launch(requestedInput) {
    if (this.#record) fail(RuntimeCode.INVALID_REQUESTED, "launched");
    const requested = validateRequested(requestedInput);
    const configDigest = hashOfJson(requested);
    // spawn_intent + sequence durable before anything spawns.
    this.#record = this.#registry.mintLaunch({
      agentId: requested.agentId, nowMs: this.#now(),
      buildRecord: ({ launchId, localSessionSequence }) =>
        createLaunchRecord({ launchId, localSessionSequence,
          requested, configDigest, nowMs: this.#now() }),
    });
    this.#journal.append({ type: "spawn_intent",
      launchId: this.#record.launchId,
      localSessionSequence: this.#record.localSessionSequence });
    try {
      await this.#acquireLease(requested);
      await this.#spawnChild(requested);
      const threadId = await this.#startThread(requested);
      await this.#register(requested, threadId);
    } catch (err) {
      await this.#settleFailed(err);
      throw err;
    }
    this.#advance(S.ACTIVE);
    this.#claimsStopped = false;
    this.#journal.append({ type: "active",
      launchId: this.#record.launchId });
    return this.status();
  }

  async #acquireLease(requested) {
    this.#lease = new LeaseOwnership({
      client: this.#leaseClient, now: this.#now,
      setTimer: this.#setTimer, clearTimer: this.#clearTimer,
      // Renewal failure stops claims immediately (§5).
      onFailure: () => { this.#claimsStopped = true; },
    });
    const lease = await this.#lease.acquire({
      agentId: requested.agentId, accountId: requested.accountId,
      launchId: this.#record.launchId,
    });
    this.#advance(S.LEASE_ACQUIRED, { lease: {
      leaseId: lease.leaseId, epoch: lease.epoch } });
  }

  async #spawnChild(requested) {
    const spec = buildSpawnSpec({ requested,
      args: this.#spawnArgs, sourceEnv: this.#sourceEnv });
    const child = assertSuspendedInJob(
      await this.#childAdapter.createSuspended(spec));
    this.#child = child;
    this.#lease.attachChild(
      `${child.pid}:${child.creationIdentity}`);
    // Creation receipt durable BEFORE resume: no window where a
    // running child exists without a durable receipt (§4).
    this.#advance(S.CHILD_CREATED, { child: {
      pid: child.pid, creationIdentity: child.creationIdentity,
      jobAssigned: true } });
    await child.resume();
  }

  async #startThread(requested) {
    this.#connection = await this.#connectionFactory(
      this.#child, requested);
    const conn = this.#connection;
    // A pre-existing home server answering instead of the owned
    // child settles failed, never adopted (§2).
    const proof = await conn.proveOwnedChild(this.#child);
    if (proof?.owned !== true) {
      fail(RuntimeCode.FOREIGN_SERVER_ANSWERED);
    }
    this.#anchorAlive = true;
    conn.onClose?.(() => this.#onAnchorLost());
    const loadedBefore = new Set(await conn.loadedThreads());
    let threadId = null;
    try {
      // Exactly one thread/start, no turn (§2).
      ({ threadId } = await conn.threadStart({ requested }));
    } catch (err) {
      // Ambiguous response: resolve from the loaded list, never
      // issue a second thread/start for one launch (§4).
      const fresh = (await conn.loadedThreads())
        .filter((id) => !loadedBefore.has(id));
      if (err?.code === "thread_start_ambiguous" &&
          fresh.length === 1) {
        threadId = fresh[0];
      } else {
        fail(RuntimeCode.THREAD_START_FAILED);
      }
    }
    if (!isNonEmptyString(threadId)) {
      fail(RuntimeCode.THREAD_START_FAILED, "malformed_response");
    }
    const loaded = await conn.loadedThreads();
    if (!loaded.includes(threadId)) {
      fail(RuntimeCode.THREAD_NOT_LOADED);
    }
    const ack = buildOwnedLaunchAck({
      launchId: this.#record.launchId, child: this.#child,
      threadId, loadedThreadIds: loaded, requested,
      nowMs: this.#now(),
    });
    this.#broker = new ApprovalBroker({
      connection: conn, launchId: this.#record.launchId, threadId,
      journal: this.#journal, now: this.#now,
      setTimer: this.#setTimer, clearTimer: this.#clearTimer,
    });
    conn.onServerRequest?.(
      (req) => this.#broker.handleServerRequest(req));
    this.#advance(S.THREAD_ACKNOWLEDGED, { accepted: {
      threadId, providerThreadRefHash: providerThreadRefHash(threadId),
      proof: ack } });
    return threadId;
  }

  async #register(requested, threadId) {
    let registration;
    try {
      registration = await this.#registrar({
        launchId: this.#record.launchId, threadId,
        providerThreadRefHash: providerThreadRefHash(threadId),
        requested,
      });
    } catch {
      // Ambiguous registration is never retried locally (§3).
      fail(RuntimeCode.REGISTRATION_FAILED);
    }
    const valid = registration &&
      isNonEmptyString(registration.registrationId) &&
      Number.isInteger(registration.sessionGeneration) &&
      registration.sessionGeneration >= 1 &&
      Number.isInteger(registration.registrationGeneration) &&
      registration.registrationGeneration >= 1;
    if (!valid) fail(RuntimeCode.REGISTRATION_FAILED, "receipt");
    // Server generations stored verbatim (§3).
    this.#advance(S.REGISTERED, { registration: {
      registrationId: registration.registrationId,
      sessionGeneration: registration.sessionGeneration,
      registrationGeneration: registration.registrationGeneration,
    } });
  }

  #onAnchorLost() {
    this.#anchorAlive = false;
    this.#claimsStopped = true;
    const dropped = this.#broker?.connectionLost();
    this.#journal.append({ type: "anchor_lost",
      launchId: this.#record?.launchId ?? null,
      settlement: dropped?.settlement ?? "in_doubt" });
  }

  /** Claim gate: active + anchor + healthy lease + known quota. */
  claimBlocker() {
    if (!this.#record || !isClaimableState(this.#record.state)) {
      return "not_active";
    }
    if (this.#claimsStopped) return "claims_stopped";
    if (!this.#anchorAlive) return "anchor_lost";
    if (!this.#registry.isClaimable(this.#record.launchId)) {
      return "registry_not_claimable";
    }
    return this.#lease.claimBlocker({
      quotaRemainingPercent: this.#quotaProvider() });
  }

  /**
   * Deliver one claimed message on the anchor connection.
   * Serial per binding, global in-flight 1, FIFO (§6); the 25s
   * grant cap is retained per delivery. Ok(false) before any
   * frame is proven-not-submitted; forwarded-but-unconfirmed
   * is in_doubt and blocks the binding.
   */
  deliver({ text, validUntilMs }) {
    const bindingKey = this.#record?.registration?.registrationId ??
      this.#record?.launchId ?? "unlaunched";
    return this.#queue.enqueue(bindingKey, async () => {
      const blocker = this.claimBlocker();
      if (blocker) {
        return { ok: false, code: RuntimeCode.NOT_CLAIMABLE,
          blocker, outcome: DeliveryOutcome.PROVEN_NOT_SUBMITTED };
      }
      const grant = issueDeliveryGrant(
        { validUntilMs, nowMs: this.#now() });
      if (!grant.ok) {
        return { ok: false, code: grant.code,
          outcome: DeliveryOutcome.PROVEN_NOT_SUBMITTED };
      }
      let started;
      try {
        started = await this.#connection.turnStart({
          threadId: this.#record.accepted.threadId, text,
          grantValidUntilMs: grant.grantValidUntilMs,
        });
      } catch {
        return { ok: false, code: "turn_start_failed",
          outcome: classifyDeliveryOutcome({ frameForwarded: true }) };
      }
      if (started?.ok === false) {
        // Ok(false): returned before any turn frame forwarded.
        return { ok: false, code: "proven_not_submitted",
          outcome: classifyDeliveryOutcome({
            probeOkFalse: true,
            frameForwarded: started.frameForwarded === true }) };
      }
      const turnId = started?.turnId;
      if (!isNonEmptyString(turnId)) {
        return { ok: false, code: "turn_unconfirmed",
          outcome: DeliveryOutcome.IN_DOUBT };
      }
      this.#inFlightTurnId = turnId;
      this.#broker.beginTurn(turnId);
      try {
        const done = await this.#connection.waitTurnCompleted(turnId);
        return { ok: done?.status === "completed", turnId,
          outcome: DeliveryOutcome.SUBMITTED,
          status: done?.status ?? "unknown" };
      } catch {
        return { ok: false, turnId, code: "turn_completion_lost",
          outcome: DeliveryOutcome.IN_DOUBT };
      } finally {
        this.#broker.endTurn(turnId);
        this.#inFlightTurnId = null;
      }
    });
  }

  /** Ordered retirement (§5); lease released last, or not at all. */
  async retire(reason = "retire") {
    if (!this.#record ||
        [S.CLOSED, S.FAILED].includes(this.#record.state)) {
      return { ok: true, alreadyClosed: true };
    }
    if (![S.ACTIVE, S.REGISTERED, S.RETIRING]
        .includes(this.#record.state)) {
      // Never reached claimable: settle as failed, same order.
      await this.#settleFailed(
        new RuntimeError("retired_before_active"));
      return { ok: true, state: S.FAILED };
    }
    if (this.#record.state !== S.RETIRING) {
      this.#advance(S.RETIRING);
    }
    const step = (name) => this.events.push(name);
    step("stop_claims"); this.#claimsStopped = true;
    step(this.#inFlightTurnId ? "fence_in_flight" : "drain_in_flight");
    if (this.#inFlightTurnId) {
      this.#queue.blockBinding(
        this.#record.registration?.registrationId ??
        this.#record.launchId);
    }
    step("close_thread");
    try {
      await this.#connection?.closeThread(
        this.#record.accepted?.threadId);
    } catch { /* termination below is the hard boundary */ }
    step("terminate_child");
    try { await this.#child?.terminateTree(); } catch { /* verify */ }
    step("verify_exit");
    const exited = this.#child
      ? await this.#child.verifyExit() === true : true;
    if (!exited) {
      // Lease held: no successor may overlap a live child.
      this.#journal.append({ type: "retire_exit_unverified",
        launchId: this.#record.launchId, reason });
      return { ok: false, code: RuntimeCode.CHILD_EXIT_UNVERIFIED,
        state: this.#record.state };
    }
    step("release_lease");
    this.#lease?.markQuiescent();
    await this.#lease?.release({ childExited: true, outcome: reason });
    try { this.#connection?.close(); } catch { /* already closed */ }
    this.#advance(S.CLOSED);
    this.#journal.append({ type: "closed",
      launchId: this.#record.launchId, reason });
    return { ok: true, state: S.CLOSED };
  }

  async #settleFailed(err) {
    const code = err instanceof RuntimeError
      ? err.code : "launch_failed";
    this.#claimsStopped = true;
    let exited = true;
    if (this.#child) {
      try { await this.#child.terminateTree(); } catch { /* verify */ }
      exited = await this.#child.verifyExit() === true;
    }
    if (this.#lease?.lease) {
      if (exited) {
        this.#lease.markQuiescent();
        try {
          await this.#lease.release(
            { childExited: true, outcome: "failed" });
        } catch { /* lease expiry is the backstop */ }
      } else {
        this.events.push("lease_held_unverified_exit");
      }
    }
    if (this.#record &&
        ![S.CLOSED, S.FAILED].includes(this.#record.state)) {
      this.#advance(S.FAILED, { failureCode: code });
    }
    this.#journal.append({ type: "failed",
      launchId: this.#record?.launchId ?? null, code,
      leaseReleased: exited });
  }

  /** Redacted status for provision/status/CLI consumers. */
  status() {
    return buildStatusView({ record: this.#record,
      lease: this.#lease, broker: this.#broker,
      claimBlocker: this.#record ? this.claimBlocker() : null });
  }
}
