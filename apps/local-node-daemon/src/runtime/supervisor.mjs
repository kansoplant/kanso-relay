// Supervisor core (plan v0.7 §2/§4/§5/§6): one serial owned
// session per agent binding, one supervisor per registry.
// Launch: lifetime lock -> reconcile prior launches -> mint
// spawn_intent -> account reservation -> suspended child in
// Job (handle retained before validation) -> reservation
// child-created mark + creation receipt -> resume -> prove
// owned server -> one thread/start -> loaded check ->
// registration -> reservation activation -> active. Recovery,
// delivery gate
// and settlement live in supervisor-{recovery,delivery,
// settlement}.mjs over one shared state object.
// Control connection contract: proveOwnedChild(child),
// loadedThreads(), threadStart({requested}),
// turnStart({threadId, text, grantValidUntilMs}),
// waitTurnCompleted(turnId), closeThread(id), close(),
// onServerRequest(fn), onClose(fn), respond/respondError.
import { hashOfJson } from "../launcher/evidence.mjs";
import { RuntimeCode, fail, isNonEmptyString } from "./errors.mjs";
import {
  LifecycleState as S, createLaunchRecord, validateRequested,
} from "./lifecycle.mjs";
import { buildOwnedLaunchAck, providerThreadRefHash }
  from "./proof.mjs";
import { LeaseOwnership } from "./lease.mjs";
import {
  assertChildAdapter, assertSuspendedInJob, buildSpawnSpec,
  createDefaultChildAdapter,
} from "./child-adapter.mjs";
import { ApprovalBroker } from "./approval-broker.mjs";
import { SerialDeliveryQueue } from "./delivery.mjs";
import { buildStatusView } from "./status-view.mjs";
import { advanceRecord } from "./supervisor-state.mjs";
import {
  assertNoBlockingPriors, recoverRejectedPriors,
  recoverSupervisor,
} from "./supervisor-recovery.mjs";
import {
  deliverMessage, gateBlocker, persistDeliveryBlock,
  refreshClaimReadiness,
} from "./supervisor-delivery.mjs";
import { retireSupervisor, settleFailed }
  from "./supervisor-settlement.mjs";

export class RuntimeSupervisor {
  #deps;
  #state = {
    record: null, child: null, connection: null, lease: null,
    broker: null, lock: null, claimsStopped: true,
    anchorAlive: false, inFlightTurnId: null, settling: false,
    loadedThreadIds: new Set(), queue: null, events: [],
    effectiveRequested: null,
  };

  constructor({ registry, leaseClient, childAdapter = null,
    connectionFactory, registrar, journal,
    now = () => Date.now(), setTimer = setTimeout,
    clearTimer = clearTimeout, sourceEnv = process.env,
    spawnArgs = ["app-server"], quotaProvider = () => null,
    approvalAuthorizer = null, queueMaxPending = 0,
    beforeActive = null }) {
    if (!registry || !connectionFactory || !registrar ||
        !journal?.append) {
      fail(RuntimeCode.INVALID_REQUESTED, "supervisor_deps");
    }
    this.#deps = { registry, leaseClient, connectionFactory,
      registrar, journal, now, setTimer, clearTimer, sourceEnv,
      spawnArgs, quotaProvider, approvalAuthorizer, beforeActive,
      // Default production path fails closed (no native adapter).
      childAdapter: assertChildAdapter(
        childAdapter ?? createDefaultChildAdapter()) };
    // No speculative claimed backlog: claim only when ready.
    this.#state.queue = new SerialDeliveryQueue(
      { maxPending: queueMaxPending });
  }

  get record() { return this.#state.record; }
  get broker() { return this.#state.broker; }
  get queue() { return this.#state.queue; }
  get events() { return this.#state.events; }

  #advance(to, patch = {}) {
    return advanceRecord(this.#deps, this.#state, to, patch);
  }

  /**
   * Explicit restart recovery before launch: proven prior-owner
   * death, persisted reconciliation of every prior launch.
   * See supervisor-recovery.mjs.
   */
  recover(options = {}) {
    return recoverSupervisor(this.#deps, this.#state, options);
  }

  async launch(requestedInput) {
    const st = this.#state;
    if (st.record) fail(RuntimeCode.INVALID_REQUESTED, "launched");
    const requested = validateRequested(requestedInput);
    // Lifetime lock first: a second supervisor never mints,
    // acquires or spawns against the same registry.
    if (!st.lock) st.lock = this.#deps.registry.acquireLock();
    // Rejected-lease recovery before mint/acquire: settle or
    // reconcile a prior refused lease, else stay blocked.
    await recoverRejectedPriors(this.#deps);
    assertNoBlockingPriors(this.#deps);
    st.record = this.#deps.registry.mintLaunch({
      agentId: requested.agentId, nowMs: this.#deps.now(),
      buildRecord: ({ launchId, localSessionSequence }) =>
        createLaunchRecord({ launchId, localSessionSequence,
          requested, configDigest: hashOfJson(requested),
          nowMs: this.#deps.now() }),
    });
    this.#deps.journal.append({ type: "spawn_intent",
      launchId: st.record.launchId,
      localSessionSequence: st.record.localSessionSequence });
    try {
      const effective = await this.#acquireLease(requested);
      await this.#spawnChild(effective);
      const threadId = await this.#startThread(effective);
      const registration = await this.#register(effective, threadId);
      // Finalization boundary (finding 1): registration-bound
      // journal/config commit + full preflight must approve
      // before ACTIVE; anything but {activate:true} settles
      // failed, never claimable.
      if (this.#deps.beforeActive) {
        const verdict = await this.#deps.beforeActive({
          record: st.record, registration, threadId });
        if (verdict?.activate !== true) {
          const code = typeof verdict?.code === "string" &&
            /^[a-z][a-z0-9_]*$/.test(verdict.code)
            ? verdict.code : "before_active_refused";
          fail(code);
        }
      }
      await this.#activateLease();
    } catch (err) {
      await settleFailed(this.#deps, st, err);
      throw err;
    }
    st.claimsStopped = false;
    this.#deps.journal.append({ type: "active",
      launchId: st.record.launchId });
    return this.status();
  }

  async #acquireLease(requested) {
    const st = this.#state;
    st.lease = new LeaseOwnership({
      client: this.#deps.leaseClient, now: this.#deps.now,
      setTimer: this.#deps.setTimer,
      clearTimer: this.#deps.clearTimer,
      onFailure: (code) => this.#onLeaseFailure(code),
    });
    const lease = await st.lease.acquire({
      agentId: requested.agentId, accountId: requested.accountId,
      groupId: requested.groupId ?? null,
      launchId: st.record.launchId,
      homeIdentity: requested.homeIdentity,
    });
    // Bind the selected account to its declared home before
    // spawn (plan v0.7 §2/§4): the accountGroups entry for
    // the exact reserved accountId in the exact group, home
    // identical to the grant home. Without a declaration
    // only the declared current account at its declared
    // home may launch. No mapping: refuse pre-spawn;
    // settleFailed releases the reservation on the no-child
    // proof or persists it rejected/unresolved. Another
    // account's home is never substituted.
    const group = (requested.accountGroups ?? [])
      .find((g) => g.groupId === lease.groupId) ?? null;
    const declared = group?.accounts
      .find((a) => a.accountId === lease.accountId) ?? null;
    const entry = declared && declared.home === lease.home
      ? declared
      : (!requested.accountGroups &&
          lease.accountId === requested.accountId &&
          lease.home === requested.codexHome
        ? { accountId: lease.accountId, home: lease.home }
        : null);
    if (!entry) {
      st.lease.markRejected("account_home_unmapped");
      fail("account_home_unmapped", lease.accountId ?? "unknown");
    }
    const { accountGroups, ...requestedFacts } = requested;
    void accountGroups;
    const effective = Object.freeze({ ...requestedFacts,
      accountId: lease.accountId, groupId: lease.groupId,
      codexHome: entry.home });
    st.effectiveRequested = effective;
    // Record the account the registry actually selected and
    // the home it resolved to, with the durable epoch.
    this.#advance(S.ACCOUNT_RESERVED, { lease: {
      leaseId: lease.leaseId, reservationId: lease.leaseId,
      epoch: lease.epoch, accountId: lease.accountId,
      groupId: lease.groupId,
      homeIdentity: requested.homeIdentity,
      accountHomeIdentity: requested.accountHomeIdentity ?? null,
      homeRef: requested.homeRef ?? null,
      homeBareName: requested.homeBareName ?? null,
      codexHome: entry.home, activated: false } });
    return effective;
  }

  async #spawnChild(requested) {
    const st = this.#state;
    const spec = buildSpawnSpec({ requested,
      args: this.#deps.spawnArgs, sourceEnv: this.#deps.sourceEnv });
    let raw;
    try {
      raw = await this.#deps.childAdapter.createSuspended(spec);
    } catch (err) {
      // An adapter that created a process before failing must
      // hand the handle back on the error for cleanup.
      if (err?.child && typeof err.child === "object") {
        st.child = err.child;
      }
      throw err;
    }
    // Retain ANY created handle before validating it: an invalid
    // child (e.g. jobAssigned=false) is still a live process
    // this supervisor owns and must terminate/verify.
    if (raw && typeof raw === "object") st.child = raw;
    const child = assertSuspendedInJob(raw);
    st.lease.attachChild(`${child.pid}:${child.creationIdentity}`);
    // Durable reservation child-created mark, then the
    // creation receipt, both BEFORE resume: from here the
    // reservation releases only on verified exit proof.
    st.lease.markChildCreated();
    this.#advance(S.CHILD_CREATED, { child: {
      pid: child.pid, creationIdentity: child.creationIdentity,
      jobAssigned: true } });
    await child.resume();
  }

  async #startThread(requested) {
    const st = this.#state;
    st.connection = await this.#deps.connectionFactory(
      st.child, requested);
    const conn = st.connection;
    const proof = await conn.proveOwnedChild(st.child);
    if (proof?.owned !== true) {
      fail(RuntimeCode.FOREIGN_SERVER_ANSWERED);
    }
    st.anchorAlive = true;
    conn.onClose?.(() => this.#onAnchorLost());
    const loadedBefore = new Set(await conn.loadedThreads());
    let threadId = null;
    try {
      ({ threadId } = await conn.threadStart({ requested }));
    } catch (err) {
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
    st.loadedThreadIds = new Set(loaded);
    const ack = buildOwnedLaunchAck({
      launchId: st.record.launchId, child: st.child,
      threadId, loadedThreadIds: loaded, requested,
      nowMs: this.#deps.now(),
    });
    st.broker = new ApprovalBroker({
      connection: conn, launchId: st.record.launchId, threadId,
      journal: this.#deps.journal, now: this.#deps.now,
      setTimer: this.#deps.setTimer,
      clearTimer: this.#deps.clearTimer,
      authorizer: this.#deps.approvalAuthorizer,
    });
    conn.onServerRequest?.(
      (req) => st.broker.handleServerRequest(req));
    this.#advance(S.THREAD_ACKNOWLEDGED, { accepted: {
      threadId, providerThreadRefHash: providerThreadRefHash(threadId),
      proof: ack } });
    return threadId;
  }

  async #register(requested, threadId) {
    const st = this.#state;
    let registration;
    try {
      registration = await this.#deps.registrar({
        launchId: st.record.launchId, threadId,
        providerThreadRefHash: providerThreadRefHash(threadId),
        requested,
      });
    } catch {
      fail(RuntimeCode.REGISTRATION_FAILED);
    }
    const valid = registration &&
      isNonEmptyString(registration.registrationId) &&
      Number.isInteger(registration.sessionGeneration) &&
      registration.sessionGeneration >= 1 &&
      Number.isInteger(registration.registrationGeneration) &&
      registration.registrationGeneration >= 1;
    if (!valid) fail(RuntimeCode.REGISTRATION_FAILED, "receipt");
    this.#advance(S.REGISTERED, { registration: {
      registrationId: registration.registrationId,
      sessionGeneration: registration.sessionGeneration,
      registrationGeneration: registration.registrationGeneration,
    } });
    return registration;
  }

  async #activateLease() {
    const st = this.#state;
    const reg = st.record.registration;
    await st.lease.activate({
      registrationId: reg.registrationId,
      sessionGeneration: reg.sessionGeneration,
      registrationGeneration: reg.registrationGeneration });
    if (!st.lease.healthy) {
      fail(RuntimeCode.LEASE_RENEW_FAILED, "before_active");
    }
    this.#advance(S.ACTIVE, { lease: { ...st.record.lease,
      activated: true, registrationId: reg.registrationId,
      sessionGeneration: reg.sessionGeneration,
      registrationGeneration: reg.registrationGeneration } });
  }

  #onLeaseFailure(code) {
    const st = this.#state;
    st.claimsStopped = true;
    this.#deps.journal.append({ type: "lease_renewal_failed",
      launchId: st.record?.launchId ?? null, code });
    // Renewal failure fences and retires the owned session; it
    // does not merely stop claims and leave the child running.
    if (st.record &&
        [S.ACTIVE, S.REGISTERED].includes(st.record.state) &&
        !st.settling) {
      void this.retire("lease_renewal_failed").catch(() => {});
    }
  }

  #onAnchorLost() {
    const st = this.#state;
    st.anchorAlive = false;
    st.claimsStopped = true;
    const dropped = st.broker?.connectionLost();
    if ((st.inFlightTurnId || (dropped?.dropped ?? 0) > 0) &&
        st.record) {
      persistDeliveryBlock(this.#deps, st, "anchor_lost",
        st.inFlightTurnId);
    }
    this.#deps.journal.append({ type: "anchor_lost",
      launchId: st.record?.launchId ?? null,
      settlement: dropped?.settlement ?? "in_doubt" });
  }

  /** The one shared claim gate (supervisor-delivery.mjs). */
  claimBlocker() { return gateBlocker(this.#deps, this.#state); }

  refreshClaimReadiness() {
    return refreshClaimReadiness(this.#deps, this.#state);
  }

  deliver(input = {}) {
    return deliverMessage(this.#deps, this.#state, input);
  }

  /** Ordered retirement; unresolved settlement retries here. */
  retire(reason = "retire", evidence = {}) {
    return retireSupervisor(this.#deps, this.#state, reason,
      evidence);
  }

  /** Redacted status for provision/status/CLI consumers. */
  status() {
    const st = this.#state;
    return buildStatusView({ record: st.record, lease: st.lease,
      broker: st.broker,
      claimBlocker: st.record ? this.claimBlocker() : null });
  }
}
