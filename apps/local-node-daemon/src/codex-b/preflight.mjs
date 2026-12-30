// Binding/model/policy preflight plus live thread/process/rollout
// verification, shared by verify and submit. Busy/verify is
// separate from permit consumption: this module never touches a
// permit, so a waiting/refused preflight leaves the permit issued.
// It also never submits, steers or widens policy.
import { Code, Outcome } from "./contract.mjs";
import {
  policyMatches,
  validateDelivery,
  validateRegistration,
} from "./binding.mjs";
import { checkExistingProcessEnv } from "./clean-env.mjs";
import { rolloutSnapshotView, verifyRolloutSnapshot } from "./receipt.mjs";

/** Verify exact binding + idle + rollout integrity. No submit. */
async function verifyLive(seam, registration) {
  const home = { homeIdentity: registration.homeIdentity };
  const loaded = await seam.loadedThreads(home);
  if (loaded?.homeIdentity !== registration.homeIdentity) {
    return { ok: false, code: Code.THREAD_HOME_MISMATCH };
  }
  if (!loaded.threadIds?.includes(registration.threadId)) {
    return { ok: false, code: Code.THREAD_NOT_LOADED };
  }
  const thread = await seam.readThread({
    ...home,
    threadId: registration.threadId,
  });
  if (
    thread?.threadId !== registration.threadId ||
    thread?.homeIdentity !== registration.homeIdentity
  ) {
    return { ok: false, code: Code.THREAD_HOME_MISMATCH };
  }
  if (thread.workspaceCwd !== registration.workspaceCwd) {
    return { ok: false, code: Code.WORKSPACE_MISMATCH };
  }
  // Model preflight: the live thread must run the registered,
  // allowed model. The wrapper never swaps models to make a turn run.
  if (thread.model !== registration.model) {
    return { ok: false, code: Code.MODEL_NOT_ALLOWED };
  }
  if (!policyMatches(registration.policy, thread.policy)) {
    return { ok: false, code: Code.POLICY_MISMATCH };
  }
  const process = await seam.verifyProcess({
    ...home,
    threadId: registration.threadId,
  });
  // PID alone is not proof: start time and executable identity are
  // required to rule out PID recycling (spec §4.2).
  if (
    process?.ok !== true ||
    process.homeIdentity !== registration.homeIdentity ||
    !Number.isInteger(process.pid) ||
    !process.startTime ||
    !process.executable
  ) {
    return { ok: false, code: Code.PROCESS_UNVERIFIED };
  }
  // Positive env provenance is mandatory (W-A3): unknown, error or
  // missing provenance refuses, even with a clean-looking env map,
  // and a missing env map never passes by omission.
  const envCheck = checkExistingProcessEnv(
    process.envObserved,
    registration,
    process.envProvenance,
  );
  if (!envCheck.ok) return { ok: false, code: envCheck.code };
  let snapshot;
  try {
    snapshot = await seam.rolloutState({
      ...home,
      threadId: registration.threadId,
    });
  } catch {
    // Unreadable rollout counts as not idle, fail-closed.
    return { ok: false, code: Code.ROLLOUT_UNREADABLE };
  }
  const integrity = verifyRolloutSnapshot({ registration, snapshot });
  if (!integrity.ok) return { ok: false, code: integrity.code };
  const view = rolloutSnapshotView(snapshot);
  // Approval pending is its own deferral (packet §4C): the daemon
  // surfaces it for the operator/Owner and never auto-accepts.
  // Waiting, not refused, and no attempt or permit is burned.
  if (snapshot.approvalPending === true) {
    return { ok: false, code: Code.APPROVAL_PENDING, busy: true, rollout: view };
  }
  if (snapshot.hiddenWaiting === true) {
    return { ok: false, code: Code.HIDDEN_WAITING, busy: true, rollout: view };
  }
  if (snapshot.idle !== true) {
    return { ok: false, code: Code.BUSY, busy: true, rollout: view };
  }
  return { ok: true, rollout: view };
}

/**
 * Run preflight for one observation kind. Returns { live } when
 * ready, or { observation } (waiting/refused, proven not submitted)
 * built by the caller's observation factory.
 */
export async function preflight({ seam, now, observation, kind, registration, delivery }) {
  const refused = (code) => ({
    observation: observation(
      kind, Outcome.REFUSED, code, registration, delivery,
      { provenNotSubmitted: true },
    ),
  });
  const regCheck = validateRegistration(registration, now());
  if (!regCheck.ok) return refused(regCheck.code);
  if (delivery !== undefined) {
    const delCheck = validateDelivery(registration, delivery);
    if (!delCheck.ok) return refused(delCheck.code);
  }
  let live;
  try {
    live = await verifyLive(seam, registration);
  } catch {
    return refused(Code.PROCESS_UNVERIFIED);
  }
  // W-B1: time-bounded authorization may expire during any awaited
  // live check; revalidate at the final boundary before returning ready.
  const finalRegCheck = validateRegistration(registration, now());
  if (!finalRegCheck.ok) return refused(finalRegCheck.code);
  if (delivery !== undefined) {
    const finalDelCheck = validateDelivery(registration, delivery);
    if (!finalDelCheck.ok) return refused(finalDelCheck.code);
  }
  if (!live.ok) {
    return {
      observation: observation(
        kind,
        live.busy ? Outcome.WAITING : Outcome.REFUSED,
        live.code,
        registration,
        delivery,
        {
          provenNotSubmitted: true,
          ...(live.rollout ? { rollout: live.rollout } : {}),
        },
      ),
    };
  }
  return { live };
}
