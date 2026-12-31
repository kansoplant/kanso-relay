// Adapter wiring for the composition root (contract §3, AC-03):
// builds the S1 admission/canonical adapters, the external Pool
// authority cache, the Codex production adapter (exact expected
// binding + native transport + Pool fencing composed over the one
// journal permit authority), preflight and submit route, and the
// journal sidecar that orders them. The raw CodexBWrapper is never
// wired directly here. Missing/unqualified native, missing expected
// binding and missing/non-external Pool fail closed with reason
// codes before claim; nothing substitutes the in-memory reference
// Pool for the external Pool authority.
import { CodexProductionAdapter } from "../codex-seam/adapter.mjs";
import { Reason } from "./disposition.mjs";
import { S1AdmissionAdapter, S1CanonicalConfirmer } from "./s1-adapters.mjs";
import {
  CachedPoolChecker, WrapperPreflightAdapter, WrapperSubmitRoute,
} from "./route.mjs";
import { buildReceiptAnchor } from "./receipt-anchor.mjs";
import { ackStatusDecision } from "./disposition-v2.mjs";

export function serverProjectionOf(binding) {
  return {
    recipientId: binding.recipientId,
    messageId: binding.messageId,
    deliveryId: binding.deliveryId,
    attemptId: binding.attemptId,
    attemptNo: binding.attemptNo,
    nodeId: binding.nodeId,
    registrationId: binding.registrationId,
    registrationGeneration: binding.registrationGeneration,
    sessionGeneration: binding.sessionGeneration,
    routeEpoch: binding.routeEpoch,
    claimLeaseId: binding.claimLeaseId,
    commandId: binding.commandId,
    payloadDigest: binding.payloadDigest,
    capabilityVersion: binding.capabilityVersion,
    accountHomeIdentity: binding.accountHomeIdentity,
  };
}

/**
 * The external Pool authority surface composition requires: the
 * journal PoolLeaseChecker port (`check`) plus the adapter fencing
 * port (`checkLease`/`readiness`/`snapshot`) over the SAME lease
 * state. The in-memory reference Pool has no `check` and carries
 * `referenceOnly`; either way it is rejected, never substituted.
 */
export function isExternalPoolAuthority(pool) {
  return Boolean(pool) && pool.referenceOnly !== true &&
    ["check", "checkLease", "readiness", "snapshot"]
      .every((m) => typeof pool[m] === "function");
}

/**
 * ctx: {deps, pkg, registration, journal, store, authority, now,
 *       payloads, poolLeaseFor}
 * deps.pool is the external Pool authority (or null/absent);
 * deps.expectedBinding is the operator-pinned exact Codex binding;
 * deps.nativeTransport is the qualified native transport (absent =
 * fail-closed native_unavailable inside the adapter).
 * Returns also `adapterError`: the pre-claim refusal code when the
 * adapter could not be composed (missing binding, unqualified
 * native provenance), else null.
 */
export function wireComposition(ctx) {
  const { deps, pkg, registration, now } = ctx;
  const admission = new S1AdmissionAdapter({
    client: deps.client,
    registration,
    store: ctx.store,
    now,
    maxClockSkewMs: deps.maxClockSkewMs ?? 30_000,
    evaluatePermission: pkg.evaluateInjectPermission,
  });
  const canonical = new S1CanonicalConfirmer({
    client: deps.client,
    store: ctx.store,
    providerSessionRef: deps.providerSessionRef ?? null,
    // G6: no evidenceProviderThreadRef config guess; the mode is
    // fixed by the pre-claim gate and persisted in the store.
    deferNotBeforeMs: deps.deferNotBeforeMs ?? 30_000,
    now,
  });
  const externalPool = isExternalPoolAuthority(deps.pool)
    ? deps.pool : null;
  const pool = externalPool ? new CachedPoolChecker(externalPool) : null;
  let wrapper = null;
  let adapterError = null;
  if (!deps.expectedBinding) {
    adapterError = Reason.EXPECTED_BINDING_MISSING;
  } else {
    try {
      // One journal permit authority, composed inside the adapter
      // with Pool fencing; the route binds journal permits on the
      // same authority and supplies final permission as its gate.
      wrapper = new CodexProductionAdapter({
        authority: ctx.authority,
        transport: deps.nativeTransport,
        expectedBinding: deps.expectedBinding,
        pool: externalPool,
        now,
      });
    } catch {
      // Unqualified native provenance / malformed binding: the
      // native side is not available to submit, full stop.
      adapterError = Reason.NATIVE_UNAVAILABLE;
    }
  }
  const payloadFor = (binding) => ctx.payloads.get(binding.commandId);
  const route = wrapper && deps.localConfig
    ? new WrapperSubmitRoute({
        wrapper,
        authority: ctx.authority,
        journal: ctx.journal,
        registration,
        payloadFor,
        poolLeaseFor: ctx.poolLeaseFor,
        localConfig: deps.localConfig,
        finalPermissionFor: async (binding, permit, context) => {
          const permission = await admission.finalPermission(
            serverProjectionOf(binding), permit.facts.admissionId);
          if (!permission.ok) return permission;
          // G7: persist the receipt anchor before the send. No
          // anchor or a persist failure refuses proven-not-
          // submitted; a submitted attempt always has its
          // digest-only recovery anchor durable.
          const built = buildReceiptAnchor({
            binding,
            registration: context?.registration,
            delivery: context?.delivery,
            rollout: context?.rollout,
            evidenceThreadRef:
              ctx.store.evidenceContext()?.evidenceThreadRef ?? null,
          });
          if (!built.ok) return { ok: false, code: built.code };
          try {
            const retained = ctx.store.retainReceiptAnchor(built.anchor);
            if (!retained.ok) return { ok: false, code: retained.code };
          } catch (err) {
            return {
              ok: false,
              code: err?.code ?? "receipt_anchor_unpersisted",
            };
          }
          return permission;
        },
      })
    : {
        submit: async () => ({
          outcome: "refused_before_accept",
          reasonCode: adapterError ?? Reason.NATIVE_UNAVAILABLE,
        }),
      };
  const preflight = wrapper && deps.localConfig
    ? new WrapperPreflightAdapter({
        wrapper,
        registration,
        payloadFor,
        poolLeaseFor: ctx.poolLeaseFor,
        localConfig: deps.localConfig,
        now,
      })
    : {
        check: async (request) => ({
          registrationId: request.binding.registrationId,
          registrationGeneration: request.binding.registrationGeneration,
          sessionGeneration: request.binding.sessionGeneration,
          providerThreadRef: request.binding.providerThreadRef,
          homeIdentityLocal: request.binding.homeIdentityLocal,
          modelOk: false, policyOk: false, processOk: false,
          threadOk: false, idle: false, integrityOk: false,
          observedAtMs: now(), reasonCode: adapterError ?? Reason.NATIVE_UNAVAILABLE,
        }),
      };
  const sidecar = new pkg.Sidecar({
    registration,
    journal: ctx.journal,
    pool: pool ?? {
      check: async (request) => ({
        kind: "unknown",
        registrationId: request.registrationId,
        homeRef: request.homeRef,
        reasonCode: Reason.POOL_UNAVAILABLE,
      }),
    },
    admission,
    preflight,
    route,
    canonical,
    nowMs: now,
    minLeaseValidityMs: deps.minLeaseValidityMs ?? 5_000,
    minPermissionValidityMs: deps.minPermissionValidityMs ?? 5_000,
    preflightMaxAgeMs: deps.preflightMaxAgeMs ?? 5_000,
  });
  return { admission, canonical, pool, wrapper, sidecar, adapterError };
}

/**
 * Lookup-gated ACK reconcile (contract §4.10). Only a proven ACK
 * (lookup queueState=acked, or an exact ACK response after lookup
 * proved claimed) records the durable completion marker bound to
 * this journal, atomically clearing the intent (AC-01). If that
 * persist fails the ACK is not locally done: ack_unknown, intent
 * retained, recovery retries the lookup before any new claim.
 */
export async function reconcileAckIntent(
  intent, { client, store, journalId, now }) {
  const fields = ["commandId", "entryId", "batchId"];
  if (!intent || fields.some(
    (f) => typeof intent[f] !== "string" || intent[f] === "")) {
    return { state: "ack_unknown", code: Reason.ACK_INTENT_UNBOUND };
  }
  const boundJournalId = journalId ?? intent.journalId ?? null;
  if (intent.journalId != null && boundJournalId !== intent.journalId) {
    return { state: "ack_unknown", code: Reason.ACK_BINDING_MISMATCH };
  }
  const proven = (reconciled) => {
    try {
      store.completeAck({
        commandId: intent.commandId,
        entryId: intent.entryId,
        batchId: intent.batchId,
        journalId: boundJournalId,
        completedAtMs: now ? now() : null,
      });
    } catch (err) {
      return {
        state: "ack_unknown",
        code: err?.code ?? Reason.ACK_COMPLETION_WRITE_FAILED,
      };
    }
    return { state: "acked", reconciled };
  };
  let status;
  try {
    status = await client.deliveryStatus(intent.entryId);
  } catch (err) {
    return { state: "ack_unknown", code: err?.code ?? "ack_lookup_unknown" };
  }
  // G4: ackStatusDecision over the extended delivery status
  // (batchId/ackedAt/attemptEvidenceState). Acked+exact batch+
  // ackedAt proves completion; claimed under the same batch
  // permits exactly one lookup-gated re-ACK; anything else holds
  // ack_unknown — never a resubmit, never a blind duplicate ACK.
  const decision = ackStatusDecision(
    { deliveryId: intent.entryId, claimLeaseId: intent.batchId }, status);
  if (!decision.ok) {
    return { state: "ack_unknown", code: decision.code };
  }
  if (decision.action === "complete") return proven(true);
  let ack;
  try {
    ack = await client.ack(intent.batchId, [intent.entryId]);
  } catch (err) {
    return { state: "ack_unknown", code: err?.code ?? "relay_outcome_unknown" };
  }
  if (ack?.batchId === intent.batchId &&
      Array.isArray(ack.acked) && ack.acked.length === 1 &&
      ack.acked[0] === intent.entryId &&
      Array.isArray(ack.missing) && ack.missing.length === 0) {
    return proven(false);
  }
  return { state: "ack_unknown", code: "ack_response_invalid" };
}

/**
 * ACK one settled/delivered binding: proven completion for this
 * exact journal+binding short-circuits (clearing only a lingering
 * matching intent); otherwise intent is made durable first, then
 * lookup-gated reconcile. Intent/completion write failure is
 * ack_unknown, never done (AC-01).
 */
export async function ackSettledDelivered(
  binding, { client, store, journalId, now }) {
  const expected = {
    commandId: binding.commandId,
    entryId: binding.deliveryId,
    batchId: binding.claimLeaseId,
    journalId,
  };
  if (store.hasAckCompletion(expected)) {
    try {
      store.completeAck({ ...expected, completedAtMs: now ? now() : null });
    } catch (err) {
      return {
        state: "ack_unknown",
        code: err?.code ?? Reason.ACK_COMPLETION_WRITE_FAILED,
      };
    }
    return { state: "acked", reconciled: true };
  }
  let intent;
  try {
    intent = store.setAckIntent({
      ...expected, recordedAtMs: now ? now() : null,
    });
  } catch (err) {
    return {
      state: "ack_unknown",
      code: err?.code ?? Reason.ACK_INTENT_WRITE_FAILED,
    };
  }
  return reconcileAckIntent(intent, { client, store, journalId, now });
}

/**
 * Record completion after the runner's exact ACK response. True
 * only when the marker bound to this journal is durable; a
 * missing/mismatched intent or write failure leaves the attempt
 * pending for recovery lookup (AC-01).
 */
export function completeRunnerAck(
  { store, journalId, now, commandId, entryId }) {
  const intent = store.ackIntent();
  if (!intent || !commandId || intent.commandId !== commandId ||
      intent.entryId !== entryId) return false;
  try {
    store.completeAck({
      commandId: intent.commandId,
      entryId: intent.entryId,
      batchId: intent.batchId,
      journalId,
      completedAtMs: now ? now() : null,
    });
    return true;
  } catch {
    return false;
  }
}
