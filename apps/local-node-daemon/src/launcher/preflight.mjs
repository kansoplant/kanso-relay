// Capability-limited preflight (launcher plan v3 points 4-7):
// one command composes observation ports through the shared
// production builder and proves pre-fence readiness without
// claiming. The builder's "observe" capability hands this module
// no claim/submit/ACK/fence/CAS/recovery port at all, the journal
// is scanned read-only through the builder's native handle
// inspector on Windows (opening it would take the writer lock
// and could run recovery writes), and the only local write is
// the evidence JSON — whose destination is validated against
// every protected runtime path before anything else, so it can
// never destroy the state being certified. The one disclosed
// server write is outstanding-check: called at most once, only
// after every other check passes, and only when the operator
// approval flag names it; otherwise blocker
// outstanding_check_write_not_approved.
//
// Exit codes: 0 pre-fence ready, 2 blocker list, 3 config
// invalid (handled by the entrypoint before this runs). Every
// internal failure is a blocker in the evidence, never a throw.
// exact_run_ready is always not_evaluated here.
import { buildProductionDependencies } from "./builder.mjs";
import { checkJournalReadOnly } from "./journal-check.mjs";

export { checkJournalReadOnly };
import {
  compareRegistrationToServerRecord, registrationEvidenceSummary,
} from "./registration-loader.mjs";
import {
  assertEvidenceRedacted, buildEvidence, hashOfJson, safeBlockerCode,
} from "./evidence.mjs";
import {
  validateEvidenceDestination, writeEvidenceAtomic,
} from "./evidence-output.mjs";
import { checkNativeObservation } from "./native-observation.mjs";
import { outstandingGate } from "../composition/disposition-v2.mjs";

const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Validate the mailbox-fence snapshot for the empty-mailbox
 * proof: version 1, all three counts present and zero (dead
 * letters block exactly like pending/claimed), and fence facts
 * either absent, explicitly released, or a well-formed sealed
 * fence (which blocks as present). Malformed fence state is
 * invalid, never carried into evidence as-is.
 */
export function validateMailboxStatus(status, recipientAgentId) {
  const invalid = { ok: false, code: "mailbox_fence_status_invalid" };
  if (!isPlain(status) || status.version !== 1 || !isPlain(status.counts)) {
    return invalid;
  }
  const { pending, claimed, deadLetter } = status.counts;
  if (![pending, claimed, deadLetter]
      .every((n) => Number.isInteger(n) && n >= 0)) {
    return invalid;
  }
  const fence = status.fence ?? null;
  let fenceState = null;
  let fenceEpoch = null;
  if (fence !== null) {
    if (!isPlain(fence) ||
        !["sealed", "released"].includes(fence.state) ||
        !Number.isInteger(fence.epoch) || fence.epoch < 1 ||
        (fence.recipientAgentId !== undefined &&
          fence.recipientAgentId !== recipientAgentId) ||
        (fence.expired !== undefined &&
          typeof fence.expired !== "boolean")) {
      return invalid;
    }
    fenceState = fence.state;
    fenceEpoch = fence.epoch;
  }
  const blockers = [];
  if (fenceState === "sealed") blockers.push("mailbox_fence_present");
  if (claimed !== 0) blockers.push("mailbox_claimed_not_zero");
  if (pending !== 0) blockers.push("mailbox_not_empty");
  if (deadLetter !== 0) blockers.push("mailbox_dead_letter_not_zero");
  return {
    ok: blockers.length === 0,
    blockers,
    summary: Object.freeze({
      fenceState, fenceEpoch, pending, claimed, deadLetter,
    }),
  };
}

async function checkMailbox({ observeClient, cfg, blockers }) {
  if (!observeClient) return null;
  let status;
  try {
    status = await observeClient.mailboxFence();
  } catch (err) {
    blockers.push(safeBlockerCode(err, "mailbox_fence_unavailable"));
    return null;
  }
  const checked = validateMailboxStatus(status, cfg.recipientAgentId);
  if (!checked.summary) {
    blockers.push(checked.code);
    return null;
  }
  blockers.push(...checked.blockers);
  return checked.summary;
}

/**
 * Run preflight over an already-validated config. Returns
 * {exitCode, evidence}. `approveOutstandingCheckWrite` is the
 * operator approval flag naming the disclosed server write.
 */
export async function runPreflight({
  cfg, configPath, env = process.env, fetchImpl,
  approveOutstandingCheckWrite = false, evidencePath = null,
  now = () => Date.now(), overrides = {},
} = {}) {
  const blockers = [];
  const platform = overrides.platform ?? process.platform;
  // Evidence destination first, before any server write: an
  // unsafe destination blocks the disclosed write too.
  if (evidencePath) {
    const dest = validateEvidenceDestination({
      evidencePath, cfg, configPath, platform,
    });
    if (!dest.ok) blockers.push(dest.code);
  }
  // Disabled (or non-single_route) makes no network call and
  // spawns no helper, preflight included: local checks only.
  const liveChecks = cfg.enabled && cfg.mode === "single_route";
  if (!liveChecks) blockers.push("daemon_not_enabled");
  if (cfg.composition?.provisionNewJournal === true) {
    // Provisioning is a separate approved operation; preflight
    // never provisions and a config still asking for it is not
    // the exact runtime config yet.
    blockers.push("provisioning_not_approved");
  }
  let built;
  try {
    built = buildProductionDependencies({
      cfg, configPath, capability: "observe", env, fetchImpl, now,
      overrides,
    });
  } catch (err) {
    blockers.push(safeBlockerCode(err, "builder_unavailable"));
    built = {
      blockers: [], registration: null, nativeTransport: null,
      poolClient: null, observeClient: null, secretValues: [],
      helperSummary: null, configHash: null, inspector: null,
      durabilityBinding: null, aclPolicy: null, platform,
    };
  }
  blockers.push(...built.blockers);
  const expected = cfg.composition?.expectedBinding ?? null;

  const native = expected && liveChecks && cfg.composition?.launcher
    ? await checkNativeObservation({
        transport: built.nativeTransport,
        expected,
        localConfig: cfg.composition.localConfig,
        helper: cfg.composition.launcher.helper,
        blockers,
      })
    : null;

  let poolSummary = null;
  if (built.poolClient && liveChecks) {
    try {
      // observe() enforces the full readiness predicate (freshness
      // of both timestamps, expiry, state, zero quota, identity);
      // an "active" label alone never passes.
      poolSummary = await built.poolClient.observe();
      const readiness = built.poolClient.readiness?.({
        registrationId: expected.registrationId,
        homeIdentity: expected.homeIdentity,
        sessionGeneration: cfg.composition.expectedSessionGeneration,
      });
      if (readiness && !readiness.ok) blockers.push(readiness.code);
    } catch (err) {
      blockers.push(safeBlockerCode(err, "pool_unavailable"));
      poolSummary = built.poolClient.summary?.() ?? null;
    }
  } else if (liveChecks && cfg.composition?.launcher) {
    blockers.push("pool_unavailable");
  }

  let journal = null;
  let journalAnchor = null;
  if (cfg.composition) {
    const checked = checkJournalReadOnly({
      cfg, configPath,
      journalPackage: overrides.journalPackage,
      inspector: built.inspector,
      platform: built.platform ?? platform,
      aclPolicy: built.aclPolicy,
    });
    if (checked.ok) {
      journal = checked.summary;
      journalAnchor = checked.anchor;
    } else {
      blockers.push(checked.code);
    }
  }

  const mailbox = liveChecks
    ? await checkMailbox({
        observeClient: built.observeClient, cfg, blockers,
      })
    : null;

  // Disclosed server write, at most once, only when everything
  // else already passes and the approval flag names it.
  let outstanding = { called: false };
  if (!approveOutstandingCheckWrite) {
    blockers.push("outstanding_check_write_not_approved");
  } else if (blockers.length === 0 && built.observeClient &&
      built.registration && journalAnchor) {
    const body = {
      registrationId: built.registration.registrationId,
      journalAnchor,
    };
    try {
      const response = await built.observeClient.outstandingCheck(body);
      outstanding = {
        called: true,
        requestHash: hashOfJson(body),
        responseHash: hashOfJson(response),
        count: Array.isArray(response?.attempts)
          ? response.attempts.length : null,
        routeEpoch: response?.provenance?.routeEpoch ?? null,
      };
      const gate = outstandingGate({
        pages: [response],
        journalAnchor,
        registrationId: built.registration.registrationId,
      });
      if (!gate.ok) blockers.push(gate.code);
      const compared = compareRegistrationToServerRecord({
        registration: built.registration,
        nodeId: cfg.composition.nodeId,
        provenance: response?.provenance,
        providerThreadRefHash: response?.providerThreadRefHash,
      });
      if (!compared.ok) blockers.push(compared.code);
      else {
        outstanding = {
          ...outstanding,
          routeEpoch: compared.routeEpoch,
          threadHashMode: compared.threadHashMode,
        };
      }
    } catch (err) {
      outstanding = { called: true, requestHash: hashOfJson(body) };
      blockers.push(safeBlockerCode(err, "outstanding_check_unavailable"));
    }
  }

  const evidenceParts = {
    timestampMs: now(),
    configHash: built.configHash,
    binding: built.registration
      ? registrationEvidenceSummary(built.registration) : null,
    helper: built.helperSummary
      ? {
          ...built.helperSummary,
          envProvenance: native?.envProvenance ?? "unknown",
          rollout: native?.rollout ?? null,
        }
      : null,
    pool: poolSummary,
    journal,
    mailbox,
    outstanding,
  };
  // The only record allowed out after a redaction failure:
  // every part null and the single hard-coded blocker. Nothing
  // is copied from the tainted evidence — a raw server/native
  // error code can be shape-valid snake_case (safeBlockerCode
  // checks shape, not provenance) yet equal a resolved secret,
  // so carrying the original blocker list (or any other field)
  // into the "safe" record would re-emit the secret to the
  // returned evidence and the CLI logger.
  const redactionFailure = () => buildEvidence({
    timestampMs: Number.isFinite(evidenceParts.timestampMs)
      ? evidenceParts.timestampMs : null,
    configHash: null, binding: null, helper: null, pool: null,
    journal: null, mailbox: null,
    outstanding: { called: outstanding.called === true },
    blockers: ["evidence_redaction_failed"],
  });
  let evidence = buildEvidence({ ...evidenceParts, blockers });
  try {
    assertEvidenceRedacted(evidence, built.secretValues);
  } catch {
    // Redaction failure: the tainted evidence is neither written
    // nor returned; only the hard-coded safe record leaves.
    return { exitCode: 2, evidence: redactionFailure() };
  }
  if (evidencePath && !blockers.includes("evidence_path_unsafe")) {
    try {
      writeEvidenceAtomic({
        evidencePath,
        contents: `${JSON.stringify(evidence, null, 2)}\n`,
        cfg, configPath, platform,
        durabilityBinding: built.durabilityBinding,
        aclPolicy: built.aclPolicy,
      });
    } catch {
      evidence = buildEvidence({
        ...evidenceParts,
        blockers: [...evidence.blockers, "evidence_unwritable"],
      });
      // The rebuilt record is a new emission: revalidate it
      // against the full deny-list before it leaves, exactly
      // like the record that was meant for the file.
      try {
        assertEvidenceRedacted(evidence, built.secretValues);
      } catch {
        return { exitCode: 2, evidence: redactionFailure() };
      }
      return { exitCode: 2, evidence };
    }
  }
  return { exitCode: evidence.preFenceReady ? 0 : 2, evidence };
}
