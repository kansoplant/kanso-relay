// Capability-limited preflight (launcher plan v3 points 4-7):
// one command composes observation ports through the shared
// production builder and proves pre-fence readiness without
// claiming. The builder's "observe" capability hands this module
// no claim/submit/ACK/fence/CAS/recovery port at all, the journal
// is scanned read-only (opening it would take the writer lock
// and could run recovery writes), and the only local write is
// the evidence JSON. The one disclosed server write is
// outstanding-check: called at most once, only after every other
// check passes, and only when the operator approval flag names
// it; otherwise blocker outstanding_check_write_not_approved.
//
// Exit codes: 0 pre-fence ready, 2 blocker list, 3 config
// invalid (handled by the entrypoint before this runs).
// exact_run_ready is always not_evaluated here.
import { existsSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { createRequire } from "node:module";
import { buildProductionDependencies } from "./builder.mjs";
import {
  compareRegistrationToServerRecord, registrationEvidenceSummary,
} from "./registration-loader.mjs";
import {
  assertEvidenceRedacted, buildEvidence, hashOfJson,
} from "./evidence.mjs";
import { outstandingGate } from "../composition/disposition-v2.mjs";

const require = createRequire(import.meta.url);
const WINDOWS_ABSOLUTE = /^([A-Za-z]:[\\/]|\\\\)/;
const resolveConfigPath = (configDir, value) =>
  isAbsolute(value) || WINDOWS_ABSOLUTE.test(value)
    ? value : resolve(configDir, value);

function loadJournalPackage() {
  const dist = (name) =>
    require(`../../../../packages/local-daemon/dist/${name}.js`);
  return {
    ...dist("journal-scan"),
    ...dist("continuity-anchor"),
    ...dist("platform"),
  };
}

/**
 * Read-only journal/anchor proof: anchor validates, segments
 * scan clean, anchor matches the journal tail exactly. A torn
 * tail or an anchor behind the tail needs recovery, which
 * preflight must not perform — both are blockers here.
 */
export function checkJournalReadOnly({ cfg, configPath, journalPackage }) {
  const pkg = journalPackage ?? loadJournalPackage();
  const composition = cfg.composition;
  const configDir = dirname(resolve(configPath));
  const journalDir = resolveConfigPath(configDir, composition.journalDir);
  const anchorPath = resolveConfigPath(
    configDir, composition.continuityAnchorPath);
  const { inspector, platform } = pkg.defaultInspector();
  const guard = {
    platform,
    ...(composition.durability?.aclOwnerSid
      ? {
          aclPolicy: {
            ownerSid: composition.durability.aclOwnerSid,
            allowSystem: composition.durability.aclAllowSystem,
          },
        }
      : {}),
  };
  const registrationId = composition.expectedBinding.registrationId;
  if (!existsSync(anchorPath) || !existsSync(journalDir)) {
    return { ok: false, code: "missing_journal_or_anchor" };
  }
  let anchor;
  try {
    anchor = pkg.readContinuityAnchor(anchorPath, inspector, guard);
  } catch (err) {
    return { ok: false, code: err?.code ?? "missing_journal_or_anchor" };
  }
  try {
    const { segmentNames } = pkg.listSegments(journalDir);
    if (segmentNames.length === 0) {
      return { ok: false, code: "missing_journal_or_anchor" };
    }
    const scan = pkg.scanJournalSegments(
      journalDir, segmentNames, registrationId, inspector, guard);
    pkg.validateAnchorAgainstRecords(anchor, scan.records, registrationId);
    if (scan.tornTailBytes > 0) {
      return { ok: false, code: "journal_recovery_required" };
    }
    const tail = scan.records.at(-1);
    if (anchor.lastSeq !== tail.seq || anchor.lastHash !== tail.hash) {
      return { ok: false, code: "journal_anchor_behind_tail" };
    }
    return {
      ok: true,
      summary: Object.freeze({
        journalId: anchor.journalId,
        lastSeq: anchor.lastSeq,
        lastHash: anchor.lastHash,
        records: scan.records.length,
        tornTailBytes: 0,
      }),
      anchor: {
        journalId: anchor.journalId,
        lastSeq: anchor.lastSeq,
        lastHash: anchor.lastHash,
      },
    };
  } catch (err) {
    return { ok: false, code: err?.code ?? "journal_integrity_failed" };
  }
}

function policyMatches(observed, expected) {
  if (!observed || typeof observed !== "object") return false;
  return observed.sandbox === expected.sandbox &&
    observed.approval === expected.approval &&
    observed.networkAccess === expected.networkAccess &&
    (observed.hookTrust ?? null) === (expected.hookTrust ?? null) &&
    Array.isArray(observed.mcpServers) &&
    observed.mcpServers.length === expected.mcpServers.length &&
    observed.mcpServers.every((v, i) => v === expected.mcpServers[i]);
}

/**
 * Native observation from the target process/session itself —
 * never config-declared values. envProvenance unknown is a
 * blocker with no waiver.
 */
async function checkNativeObservation({ transport, expected, blockers }) {
  if (!transport || transport.available !== true) return null;
  const homeIdentity = expected.homeIdentity;
  let envProvenance = "unknown";
  try {
    const loaded = await transport.loadedThreads({ homeIdentity });
    if (!loaded.threadIds?.includes(expected.threadId)) {
      blockers.push("native_thread_not_loaded");
    }
    const thread = await transport.readThread({
      homeIdentity, threadId: expected.threadId,
    });
    if (thread.workspaceCwd !== expected.workspaceCwd ||
        thread.model !== expected.model ||
        !policyMatches(thread.policy, expected.policy)) {
      blockers.push("native_binding_mismatch");
    }
    const process_ = await transport.verifyProcess({ homeIdentity });
    envProvenance = process_.envProvenance ?? "unknown";
    if (envProvenance !== "verified") {
      blockers.push("env_provenance_unknown");
    }
  } catch (err) {
    blockers.push(err?.code ?? "native_unavailable");
  }
  return Object.freeze({ envProvenance });
}

async function checkMailbox({ observeClient, cfg, blockers }) {
  if (!observeClient) return null;
  let status;
  try {
    status = await observeClient.mailboxFence();
  } catch (err) {
    blockers.push(err?.code ?? "mailbox_fence_unavailable");
    return null;
  }
  const counts = status?.counts ?? {};
  const fence = status?.fence ?? null;
  const summary = Object.freeze({
    fenceState: fence?.state ?? null,
    fenceEpoch: fence?.epoch ?? null,
    pending: counts.pending ?? null,
    claimed: counts.claimed ?? null,
    deadLetter: counts.deadLetter ?? null,
  });
  if (status?.version !== 1 ||
      ![counts.pending, counts.claimed, counts.deadLetter]
        .every((n) => Number.isInteger(n) && n >= 0)) {
    blockers.push("mailbox_fence_status_invalid");
    return summary;
  }
  if (fence && fence.state !== "released") {
    blockers.push("mailbox_fence_present");
  }
  if (counts.claimed !== 0) blockers.push("mailbox_claimed_not_zero");
  if (counts.pending !== 0) blockers.push("mailbox_not_empty");
  return summary;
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
  const built = buildProductionDependencies({
    cfg, configPath, capability: "observe", env, fetchImpl, now,
    overrides,
  });
  blockers.push(...built.blockers);
  const expected = cfg.composition?.expectedBinding ?? null;

  const native = expected && liveChecks
    ? await checkNativeObservation({
        transport: built.nativeTransport, expected, blockers,
      })
    : null;

  let poolSummary = null;
  if (built.poolClient && liveChecks) {
    try {
      poolSummary = await built.poolClient.observe();
      if (poolSummary.leaseState !== "active") {
        blockers.push("pool_lease_mismatch");
      }
    } catch (err) {
      blockers.push(err?.code ?? "pool_unavailable");
      poolSummary = built.poolClient.summary();
    }
  }

  let journal = null;
  let journalAnchor = null;
  if (cfg.composition) {
    const checked = checkJournalReadOnly({
      cfg, configPath, journalPackage: overrides.journalPackage,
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
      });
      if (!compared.ok) blockers.push(compared.code);
      else outstanding = { ...outstanding, routeEpoch: compared.routeEpoch };
    } catch (err) {
      outstanding = { called: true, requestHash: hashOfJson(body) };
      blockers.push(err?.code ?? "outstanding_check_unavailable");
    }
  }

  const evidence = buildEvidence({
    timestampMs: now(),
    configHash: built.configHash,
    binding: built.registration
      ? registrationEvidenceSummary(built.registration) : null,
    helper: built.helperSummary
      ? { ...built.helperSummary, envProvenance: native?.envProvenance ?? "unknown" }
      : null,
    pool: poolSummary,
    journal,
    mailbox,
    outstanding,
    blockers,
  });
  assertEvidenceRedacted(evidence, built.secretValues);
  if (evidencePath) {
    try {
      writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`,
        { mode: 0o600 });
    } catch {
      const withBlocker = buildEvidence({
        timestampMs: evidence.timestampMs,
        configHash: evidence.configHash,
        binding: evidence.binding, helper: evidence.helper,
        pool: evidence.pool, journal: evidence.journal,
        mailbox: evidence.mailbox, outstanding: evidence.outstanding,
        blockers: [...evidence.blockers, "evidence_unwritable"],
      });
      return { exitCode: 2, evidence: withBlocker };
    }
  }
  return { exitCode: evidence.preFenceReady ? 0 : 2, evidence };
}
