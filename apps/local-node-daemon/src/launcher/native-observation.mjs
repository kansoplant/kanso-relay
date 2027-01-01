// Native live-fact observation for preflight (launcher plan v3
// point 5): every fact comes from the target process/session
// itself, never from config-declared strings, and every check
// runs even when an earlier one fails — an honest blocker (e.g.
// env provenance unknown from the current helper) must not mask
// the rollout/process/home facts behind it. Reuses the wrapper's
// own verification primitives (policyMatches,
// checkExistingProcessEnv, verifyRolloutSnapshot) so preflight
// certifies exactly what runtime submit preflight would accept,
// without permit consumption, send or recovery: the only
// transport ports touched are the four observation ports.
import { policyMatches } from "../codex-b/binding.mjs";
import { checkExistingProcessEnv } from "../codex-b/clean-env.mjs";
import { verifyRolloutSnapshot } from "../codex-b/receipt.mjs";
import { safeBlockerCode } from "./evidence.mjs";

/**
 * Observe the live thread/process/rollout against the pinned
 * expected binding. `expected` is composition.expectedBinding,
 * `localConfig` composition.localConfig, `helper` the launcher
 * helper pin (pid/expectedProcess/codexHome). Appends blocker
 * codes and returns {envProvenance, rollout} evidence facts
 * (rollout is a path-free summary or null).
 */
export async function checkNativeObservation({
  transport, expected, localConfig, helper, blockers,
}) {
  let envProvenance = "unknown";
  let rollout = null;
  if (!transport || transport.available !== true) {
    blockers.push("native_unavailable");
    return Object.freeze({ envProvenance, rollout });
  }
  const homeIdentity = expected.homeIdentity;
  const registration = {
    threadId: expected.threadId,
    homeIdentity,
    homeRealPath: localConfig.homeRealPath,
  };

  try {
    const loaded = await transport.loadedThreads({ homeIdentity });
    if (loaded?.homeIdentity !== homeIdentity) {
      blockers.push("thread_home_mismatch");
    }
    if (!Array.isArray(loaded?.threadIds) ||
        !loaded.threadIds.includes(expected.threadId)) {
      blockers.push("native_thread_not_loaded");
    }
  } catch (err) {
    blockers.push(safeBlockerCode(err, "native_unavailable"));
  }

  try {
    const thread = await transport.readThread({
      homeIdentity, threadId: expected.threadId,
    });
    if (thread?.threadId !== expected.threadId ||
        thread?.homeIdentity !== homeIdentity) {
      blockers.push("thread_home_mismatch");
    }
    if (thread?.workspaceCwd !== expected.workspaceCwd) {
      blockers.push("workspace_mismatch");
    }
    if (thread?.model !== expected.model ||
        !localConfig.allowedModels.includes(thread?.model)) {
      blockers.push("model_not_allowed");
    }
    if (!policyMatches(expected.policy, thread?.policy)) {
      blockers.push("policy_mismatch");
    }
  } catch (err) {
    blockers.push(safeBlockerCode(err, "native_unavailable"));
  }

  try {
    const process_ = await transport.verifyProcess({
      homeIdentity, threadId: expected.threadId,
    });
    envProvenance = process_?.envProvenance ?? "unknown";
    // Exact process identity: pid alone proves nothing, and a
    // process other than the pinned one is unverified even when
    // the transport calls it ok.
    if (process_?.ok !== true ||
        process_.homeIdentity !== homeIdentity ||
        process_.pid !== helper.pid ||
        process_.startTime !== helper.expectedProcess.startTime ||
        process_.executable !== helper.expectedProcess.executable) {
      blockers.push("process_unverified");
    }
    // Positive env provenance over the exact observed env map:
    // verified string with a null/wrong-home/override map fails
    // here, not by omission.
    const envCheck = checkExistingProcessEnv(
      process_?.envObserved, registration, envProvenance);
    if (!envCheck.ok) {
      blockers.push(envCheck.code ===
        "existing_process_env_provenance_unknown"
        ? "env_provenance_unknown" : envCheck.code);
    }
  } catch (err) {
    blockers.push(safeBlockerCode(err, "process_unverified"));
  }

  try {
    const snapshot = await transport.rolloutState({
      homeIdentity, threadId: expected.threadId,
    });
    const integrity = verifyRolloutSnapshot({ registration, snapshot });
    if (!integrity.ok) {
      blockers.push(integrity.code);
    } else {
      rollout = Object.freeze({
        idle: snapshot.idle === true,
        approvalPending: snapshot.approvalPending === true,
        hiddenWaiting: snapshot.hiddenWaiting === true,
        offset: snapshot.offset,
        sequence: snapshot.sequence,
      });
      if (snapshot.approvalPending === true) {
        blockers.push("approval_pending");
      }
      if (snapshot.hiddenWaiting === true) {
        blockers.push("hidden_waiting");
      }
      if (snapshot.idle !== true) blockers.push("thread_busy");
    }
  } catch (err) {
    // Unreadable/missing rollout counts as not idle, fail-closed.
    blockers.push(safeBlockerCode(err, "rollout_unreadable"));
  }

  return Object.freeze({ envProvenance, rollout });
}
