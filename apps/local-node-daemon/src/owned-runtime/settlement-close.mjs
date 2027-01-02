// Owned-runtime close/settlement verdict (PR #133 finding
// 11): retiring the owned session reports ok ONLY when the
// launch record is settled-terminal with positive evidence.
// Composition close failures, retire exceptions and negative
// quiesce/release/exit verdicts return ok:false with an exact
// resumable ownership receipt persisted through the guard
// beside the registry — launch identity + settlement facts
// (child/reservation identifiers, never tokens) — so a restart or
// operator resumes reconciliation from precisely this state.
// The registry record remains authoritative; the receipt is
// its durable, self-contained copy. The caller (command.mjs)
// retries settlement bounded, then propagates held/nonzero.
import { join } from "node:path";
import { isSettledTerminalRecord } from "../runtime/lifecycle.mjs";

export function createCloseHandler({ state, guard, registryDir, now }) {
  function persistOwnershipReceipt(code) {
    const record = state.supervisor?.record;
    if (!record) return null;
    const receipt = {
      schemaVersion: 1,
      kind: "local_node_daemon_ownership_receipt",
      launchId: record.launchId,
      agentId: record.agentId,
      localSessionSequence: record.localSessionSequence,
      state: record.state,
      code,
      settlement: record.settlement ?? null,
      child: record.child ?? null,
      lease: (record.lease ?? record.settlement?.lease) ? {
        leaseId: (record.lease ??
          record.settlement.lease).leaseId ?? null,
        epoch: (record.lease ??
          record.settlement.lease).epoch ?? null,
        accountId: (record.lease ??
          record.settlement.lease).accountId ?? null,
        groupId: (record.lease ??
          record.settlement.lease).groupId ?? null,
      } : null,
      rejectedLease: record.settlement?.rejectedLease ?? null,
      unresolvedAcquire:
        record.settlement?.unresolvedAcquire ?? null,
      // Local reservation identity (account-group registry is
      // authoritative for epoch/barrier state).
      reservation: (record.lease ??
        record.settlement?.lease) ? {
        reservationId: (record.lease ??
          record.settlement.lease).leaseId ?? null,
        accountId: (record.lease ??
          record.settlement.lease).accountId ?? null,
        groupId: (record.lease ??
          record.settlement.lease).groupId ?? null,
        epoch: (record.lease ??
          record.settlement.lease).epoch ?? null,
      } : null,
      registration: record.registration ?? null,
      recordedAtMs: now(),
    };
    guard.publishFile(join(registryDir, "ownership-receipt.json"),
      `${JSON.stringify(receipt, null, 2)}\n`);
    return { launchId: receipt.launchId, state: receipt.state,
      code, attempts: record.settlement?.attempts ?? null };
  }

  return async function close(reason = "retire") {
    let compositionError = null;
    try { state.composition?.close(); }
    catch (err) { compositionError = err; }
    state.composition = null;
    let retire = null;
    if (state.supervisor?.record &&
        !isSettledTerminalRecord(state.supervisor.record)) {
      try {
        retire = await state.supervisor.retire(reason);
      } catch (err) {
        retire = { ok: false,
          code: err?.code ?? "settlement_unresolved",
          state: state.supervisor.record.state };
      }
    }
    const settled = !state.supervisor?.record ||
      isSettledTerminalRecord(state.supervisor.record);
    if (settled && !compositionError &&
        (!retire || retire.ok !== false)) {
      return { ok: true,
        state: state.supervisor?.record?.state ?? null,
        alreadyClosed: retire?.alreadyClosed === true };
    }
    const code = retire?.ok === false
      ? retire.code ?? "settlement_unresolved"
      : compositionError
        ? compositionError.code ?? "composition_close_failed"
        : "settlement_unresolved";
    let receipt = null;
    try {
      receipt = persistOwnershipReceipt(code);
    } catch {
      return { ok: false, code: "settlement_receipt_unpersisted",
        state: state.supervisor?.record?.state ?? null, receipt: null };
    }
    return { ok: false, code,
      state: state.supervisor?.record?.state ?? null, receipt };
  };
}
