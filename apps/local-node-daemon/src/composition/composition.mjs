// Composition root (contract §3): connects runOnce single_route to
// the real journal sidecar through explicit production adapters.
// Order is recovery -> readiness/Pool -> claim(1) -> intent ->
// admission -> final current-permission recheck -> inject_started ->
// one permit submit -> outcome -> evidence -> settled -> ACK.
// Any server link that does not exist yet holds fail-closed with a
// reason code (contract §9); nothing here synthesizes success.
// Canary concurrency is 1: no general lane/priority in this slice.
import { createRequire } from "node:module";
import { runOnce as relayRunOnce } from "../relay/single-route.mjs";
import {
  Disposition, Reason, classifySidecarResult,
} from "./disposition.mjs";
import { JournalPermitAuthority } from "./permit-authority.mjs";
import {
  ackSettledDelivered, completeRunnerAck, reconcileAckIntent,
  wireComposition,
} from "./wiring.mjs";
import {
  bindingForClaim, checkReadiness, runClaimedAttempt,
} from "./attempt-runner.mjs";
import { CompositionStateStore } from "./state-store.mjs";
import { LeaseKeeper } from "./lease-keeper.mjs";
import {
  markStoreContinuityLoss, recoverOpenAttempts,
} from "./recovery.mjs";
import { compositionHealth } from "./health.mjs";

const require = createRequire(import.meta.url);
const dist = (name) => require(`../../../../packages/local-daemon/dist/${name}.js`);


function loadJournalPackage() {
  return {
    Journal: dist("journal").Journal,
    Sidecar: dist("sidecar").Sidecar,
    parseRegistration: dist("registration").parseRegistration,
    evaluateInjectPermission: dist("admission").evaluateInjectPermission,
    grantDetail: dist("admission").grantDetail,
    evaluatePoolLease: dist("pool-lease").evaluatePoolLease,
    expectedLeaseDetail: dist("pool-lease").expectedLeaseDetail,
    expectedLeaseFromDetail: dist("pool-lease").expectedLeaseFromDetail,
  };
}

export class DaemonComposition {
  #deps;
  #pkg;
  #journal;
  #sidecar = null;
  #store = null;
  #admission = null;
  #canonical = null;
  #authority;
  #wrapper = null;
  #adapterError = null;
  #pool = null;
  #keeper;
  #payloads = new Map();
  #running = false;
  #lastHandlerOutcome = null;
  #heldReason = null;
  #ownsJournal = false;

  constructor(deps) {
    this.#deps = deps;
    this.#pkg = deps.journalPackage ?? loadJournalPackage();
    this.#now = deps.now ?? (() => Date.now());
    this.registration = this.#pkg.parseRegistration(deps.registration);
    this.#authority = new JournalPermitAuthority({ now: this.#now });
    this.#keeper = new LeaseKeeper({
      client: deps.client,
      now: this.#now,
      setTimer: deps.setTimer ?? setTimeout,
      clearTimer: deps.clearTimer ?? clearTimeout,
      maxRenewals: deps.maxLeaseRenewals ?? 9,
      holdDeadlineMs: deps.leaseHoldDeadlineMs ?? 25 * 60_000,
    });
    try {
      this.#store = new CompositionStateStore(deps.stateStorePath);
    } catch (err) {
      this.#heldReason = err?.code ?? Reason.STATE_CORRUPT;
    }
    try {
      if (deps.journal) {
        this.#journal = deps.journal;
      } else {
        this.#journal = this.#pkg.Journal.open({
          dir: deps.journalDir,
          registrationId: this.registration.registrationId,
          continuityAnchorPath: deps.continuityAnchorPath,
          provisionNewJournal: deps.provisionNewJournal === true,
          nowMs: this.#now,
          // Durability seam inside Journal.open (AC-03).
          ...(deps.durability ? { durability: deps.durability } : {}),
          ...(deps.durabilityGuard ? { guard: deps.durabilityGuard } : {}),
        });
        this.#ownsJournal = true;
      }
    } catch (err) {
      // Missing journal/anchor never provisions silently (§7.1).
      // An unlinked native durability binding keeps its own code:
      // native_unavailable, never masked as a missing journal.
      this.#heldReason ??= [Reason.NATIVE_UNAVAILABLE,
        "durability_platform_mismatch"].includes(err?.code)
        ? err.code
        : Reason.MISSING_JOURNAL_OR_ANCHOR;
      this.#journalError = err?.code ?? "journal_open_failed";
    }
    if (this.#journal && this.#store && !this.#heldReason) {
      try {
        markStoreContinuityLoss(this.#journal, this.#store);
      } catch (err) {
        this.#heldReason = err?.code ?? Reason.STATE_MISSING;
      }
    }
    if (this.#journal && this.#store && !this.#heldReason) {
      this.#wire();
    }
  }

  #now;
  #journalError = null;

  #wire() {
    const wired = wireComposition({
      deps: this.#deps,
      pkg: this.#pkg,
      registration: this.registration,
      journal: this.#journal,
      store: this.#store,
      authority: this.#authority,
      now: this.#now,
      payloads: this.#payloads,
      poolLeaseFor: (binding) => this.#poolLeaseFor(binding),
    });
    this.#admission = wired.admission;
    this.#canonical = wired.canonical;
    this.#pool = wired.pool;
    this.#wrapper = wired.wrapper;
    this.#adapterError = wired.adapterError;
    this.#sidecar = wired.sidecar;
  }

  #poolLeaseFor(binding) {
    const attempt = this.#sidecar?.attempts().get(binding.commandId);
    const expected = attempt?.expectedPoolLease ?? null;
    if (expected) return this.#pool?.refreshedLease(expected) ?? expected;
    const ok = this.#pool?.lastOk;
    return ok
      ? {
          poolLeaseRef: ok.poolLeaseRef, fencingEpoch: ok.fencingEpoch,
          ownership: ok.ownership, leaseScope: ok.leaseScope,
          expiresAtMs: ok.expiresAtMs,
        }
      : null;
  }

  /** Claim -> AttemptBinding (contract §2). */
  bindingForClaim(claim) {
    return bindingForClaim(claim, {
      registration: this.registration, nodeId: this.#deps.nodeId,
    });
  }

  /** Readiness/Pool pre-check before claim (contract §4.2, R3). */
  readiness() {
    return checkReadiness({
      deps: this.#deps,
      registration: this.registration,
      pool: this.#pool,
      wrapper: this.#wrapper,
      adapterError: this.#adapterError,
      evaluatePoolLease: this.#pkg.evaluatePoolLease,
      now: this.#now,
    });
  }

  #handler(claim) {
    return runClaimedAttempt(claim, {
      deps: this.#deps,
      registration: this.registration,
      sidecar: this.#sidecar,
      canonical: this.#canonical,
      admission: this.#admission,
      store: this.#store,
      journalId: this.#journal.journalId,
      keeper: this.#keeper,
      payloads: this.#payloads,
      now: this.#now,
      setOutcome: (outcome) => { this.#lastHandlerOutcome = outcome; },
    });
  }

  /** Lookup-gated ACK reconcile (contract §4.10). */
  reconcileAckIntent(intent) {
    return reconcileAckIntent(intent, {
      client: this.#deps.client, store: this.#store,
      journalId: this.#journal?.journalId ?? null, now: this.#now,
    });
  }

  #ackSettledDelivered(binding) {
    return ackSettledDelivered(binding, {
      client: this.#deps.client, store: this.#store,
      journalId: this.#journal.journalId, now: this.#now,
    });
  }

  async recover() {
    if (this.#heldReason) {
      return {
        blocked: {
          disposition: Disposition.CANONICAL_PENDING,
          code: this.#heldReason, commandId: null,
        },
        actions: [],
      };
    }
    return recoverOpenAttempts({
      journal: this.#journal,
      sidecar: this.#sidecar,
      admission: this.#admission,
      canonical: this.#canonical,
      store: this.#store,
      now: this.#now,
      grantDetail: this.#pkg.grantDetail,
      expectedLeaseDetail: this.#pkg.expectedLeaseDetail,
      ackSettledDelivered: (binding) => this.#ackSettledDelivered(binding),
      reconcileAckIntent: (intent) => this.reconcileAckIntent(intent),
    });
  }

  /** Operator exact-receipt / proven-not-injected reconcile (§4.9). */
  async operatorReconcile(commandId, proof) {
    if (this.#heldReason) {
      return { state: "held", disposition: Disposition.CANONICAL_PENDING, code: this.#heldReason };
    }
    const result = await this.#sidecar.reconcileInDoubt(commandId, proof);
    const hold = this.#canonical.holdFor(commandId) ?? null;
    const classified = classifySidecarResult(result, hold);
    if (classified.ackable) {
      const attempt = this.#sidecar.attempts().get(commandId);
      const ack = await this.#ackSettledDelivered(attempt.binding);
      return ack.state === "acked"
        ? { state: "acked", disposition: Disposition.DELIVERED }
        : { state: "ack_unknown", disposition: Disposition.ACK_UNKNOWN, code: ack.code };
    }
    return {
      state: result.status === "settled" ? "settled" : "held",
      disposition: classified.disposition,
      code: classified.code,
    };
  }

  async runOnce() {
    const deps = this.#deps;
    if (!deps.cfg.enabled) return { state: "disabled" };
    if (deps.cfg.mode === "shadow") {
      // R5: no passive shadow endpoint is authorized yet; the
      // composition never falls back to GET /queue (it requeues).
      // Shadow belongs to the entrypoint workstream.
      return {
        state: "held",
        disposition: Disposition.CANONICAL_PENDING,
        code: "shadow_pending_observation_blocked",
      };
    }
    if (this.#running) {
      return { state: "held", disposition: Disposition.CANONICAL_PENDING, code: Reason.COMPOSITION_BUSY };
    }
    this.#running = true;
    try {
      const recovery = await this.recover();
      if (recovery.blocked) {
        return {
          state: "held",
          disposition: recovery.blocked.disposition,
          code: recovery.blocked.code,
          commandId: recovery.blocked.commandId,
          recoveryActions: recovery.actions,
        };
      }
      // Recovery resolved every open attempt: any lease keeper from
      // a previous held run has nothing left to hold.
      this.#keeper.stop();
      const readiness = await this.readiness();
      if (!readiness.ready) {
        return readiness.deferred
          ? { state: "deferred", disposition: Disposition.DEFERRED, code: readiness.code }
          : { state: "held", disposition: Disposition.CANONICAL_PENDING, code: readiness.code };
      }
      this.#lastHandlerOutcome = null;
      const result = await relayRunOnce({
        cfg: deps.cfg,
        client: deps.client,
        handler: (claim) => this.#handler(claim),
        // One-claim gatekeeper (plan v3 §1); absent while config
        // declares one holds gatekeeper_missing before claim.
        gatekeeper: deps.gatekeeper ?? null,
        nowMs: this.#now(),
      });
      return this.#translateRunResult(result);
    } finally {
      this.#running = false;
    }
  }

  #translateRunResult(result) {
    const outcome = this.#lastHandlerOutcome;
    if (result.state === "acked") {
      // Server ACK proven; locally done only once the completion
      // marker bound to this journal is durable (AC-01). Failure
      // or a missing/mismatched intent reports ack_unknown and
      // recovery reconciles by lookup before any new claim.
      const completed = completeRunnerAck({
        store: this.#store, journalId: this.#journal.journalId,
        now: this.#now, commandId: outcome?.commandId,
        entryId: result.entryId,
      });
      if (!completed) {
        return {
          state: "ack_unknown",
          disposition: Disposition.ACK_UNKNOWN,
          code: Reason.ACK_COMPLETION_WRITE_FAILED,
          entryId: result.entryId,
          commandId: outcome?.commandId ?? null,
        };
      }
      this.#keeper.stop();
      return { ...result, disposition: Disposition.DELIVERED };
    }
    if (result.state === "ack_unknown" || result.state === "ack_missing") {
      return {
        state: "ack_unknown",
        disposition: Disposition.ACK_UNKNOWN,
        code: result.code ?? "ack_unknown",
        entryId: result.entryId,
      };
    }
    if (result.state === "held" && result.code === "settled_no_ack" && outcome) {
      this.#keeper.stop();
      return {
        state: "settled",
        disposition: outcome.disposition,
        code: outcome.code,
        ack: "not_required",
        entryId: result.entryId,
        commandId: outcome.commandId,
      };
    }
    if (result.state === "held" && outcome) {
      return {
        ...result,
        state: outcome.disposition === Disposition.ACK_UNKNOWN
          ? "ack_unknown" : result.state,
        disposition: outcome.disposition,
        code: outcome.code,
        commandId: outcome.commandId,
      };
    }
    if (result.state === "idle") this.#keeper.stop();
    return result;
  }

  /** Redacted health: counts + reason codes only (contract §7). */
  health() {
    return compositionHealth({
      heldReason: this.#heldReason,
      journalError: this.#journalError,
      journal: this.#journal,
      sidecar: this.#sidecar,
      store: this.#store,
      wrapper: this.#wrapper,
      adapterError: this.#adapterError,
      pool: this.#pool,
      keeper: this.#keeper,
    });
  }

  get journal() { return this.#journal; }
  get sidecar() { return this.#sidecar; }
  get store() { return this.#store; }
  get leaseKeeper() { return this.#keeper; }
  /** The composed CodexProductionAdapter (null when held). */
  get codexAdapter() { return this.#wrapper; }
  /** The one journal permit authority behind the adapter. */
  get permitAuthority() { return this.#authority; }

  close() {
    this.#keeper.stop();
    if (this.#ownsJournal) this.#journal?.close();
  }
}

export function createComposition(deps) {
  return new DaemonComposition(deps);
}
