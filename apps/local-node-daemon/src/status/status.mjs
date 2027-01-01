// Status (plan v0.5 §7): read-only, scoped, redacted delivery
// state — queued/claimed/submitted/receipt/ACKed/in-doubt —
// from the local journal + scoped server views.
//
// Hard boundaries, by construction:
// - No GET /queue (it requeues expired leases): the server port
//   is a frozen object exposing only mailboxFence(), the
//   own-recipient passive snapshot. There is no claim, renew,
//   ACK, fence, CAS, outstanding-check or recovery method to
//   call, and no write/recovery composition is imported.
// - No cross-agent statistics: mailbox counts are this
//   recipient's own; a snapshot naming another recipient is
//   rejected, never reported.
// - No admin decrypt authority and no credential resolution:
//   the agent token is read from the configured env name by the
//   relay client at call time (DPAPI-reference setups without
//   the env token get local status plus a server-unavailable
//   blocker, never a plaintext fallback).
// - Redacted output: allowlisted counts/codes/ids only — no
//   paths, tokens, payload, home/thread references. The record
//   passes the evidence redaction guard before it leaves.
import fs from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { RelayClient } from "../relay/client.mjs";
import { validateRelayConfig } from "../relay/config.mjs";
import {
  assertEvidenceRedacted, safeBlockerCode,
} from "../launcher/evidence.mjs";
import { readJournalReadOnly } from "./journal-reader.mjs";
import { join } from "node:path";
import { createPathGuard } from "../owned-runtime/path-guard.mjs";
import { readCommittedConfig } from "../provision/finalize.mjs";

const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const WINDOWS_ABSOLUTE = /^([A-Za-z]:[\\/]|\\\\)/;

/**
 * Derive per-attempt delivery buckets from journal records.
 * Mirrors the journal package's attempt-machine semantics:
 * only a `settled` record closes an attempt; in_doubt is a
 * journaled in_doubt transition or an ambiguous /
 * protocol_mismatch outcome. Buckets are mutually exclusive
 * current states; `acked` additionally requires a proven ACK
 * completion marker (state store), settled without one is
 * reported separately, never assumed ACKed.
 */
export function deriveDeliveryCounts(records, ackCompletionIds = new Set()) {
  const attempts = new Map();
  for (const record of records ?? []) {
    if (!record?.commandId) continue;
    let attempt = attempts.get(record.commandId);
    if (!attempt) {
      attempt = { transitions: [], outcome: null };
      attempts.set(record.commandId, attempt);
    }
    attempt.transitions.push(record.transition);
    if (record.transition === "outcome_recorded" &&
        typeof record.detail?.outcome === "string") {
      attempt.outcome = record.detail.outcome;
    }
  }
  const counts = {
    claimed: 0, submitted: 0, receipt: 0, acked: 0,
    settledUnacked: 0, inDoubt: 0, held: 0, open: 0, total: attempts.size,
  };
  for (const [commandId, attempt] of attempts) {
    const seen = new Set(attempt.transitions);
    const last = attempt.transitions.at(-1);
    const inDoubt = last === "in_doubt" ||
      (last === "outcome_recorded" &&
        ["ambiguous", "protocol_mismatch"].includes(attempt.outcome));
    if (last === "settled") {
      if (ackCompletionIds.has(commandId)) counts.acked += 1;
      else counts.settledUnacked += 1;
    } else if (inDoubt) counts.inDoubt += 1;
    else if (seen.has("evidence_reported") ||
        seen.has("canonical_confirmed") ||
        seen.has("reconciled_delivered")) counts.receipt += 1;
    else if (seen.has("inject_started") ||
        seen.has("outcome_recorded")) counts.submitted += 1;
    else if (seen.has("intent_prepared")) counts.claimed += 1;
    else counts.held += 1;
    if (last !== "settled") counts.open += 1;
  }
  return Object.freeze(counts);
}

/** Frozen status server port: own-mailbox fence snapshot only. */
export function statusServerPort(client) {
  return Object.freeze({ mailboxFence: () => client.mailboxFence() });
}

function validateMailboxSnapshot(status, recipientAgentId) {
  if (!isPlain(status) || status.version !== 1 || !isPlain(status.counts)) {
    return null;
  }
  const { pending, claimed, deadLetter } = status.counts;
  if (![pending, claimed, deadLetter]
      .every((n) => Number.isInteger(n) && n >= 0)) return null;
  const fence = status.fence ?? null;
  let fenceState = null;
  let fenceEpoch = null;
  if (fence !== null) {
    if (!isPlain(fence) ||
        !["sealed", "released"].includes(fence.state) ||
        !Number.isInteger(fence.epoch) || fence.epoch < 1 ||
        (fence.recipientAgentId !== undefined &&
          fence.recipientAgentId !== recipientAgentId)) return null;
    fenceState = fence.state;
    fenceEpoch = fence.epoch;
  }
  return Object.freeze({
    queued: pending, claimed, deadLetter, fenceState, fenceEpoch,
  });
}

function readAckCompletionIds(cfg, configPath, blockers) {
  const configDir = dirname(resolve(configPath));
  const value = cfg.composition.stateStorePath;
  const path = isAbsolute(value) || WINDOWS_ABSOLUTE.test(value)
    ? value : resolve(configDir, value);
  if (!fs.existsSync(path)) return new Set();
  try {
    const parsed = JSON.parse(fs.readFileSync(path, "utf8"));
    if (!isPlain(parsed) || parsed.v !== 1 ||
        (parsed.ackCompletions !== undefined &&
          !isPlain(parsed.ackCompletions))) {
      blockers.push("status_state_store_corrupt");
      return new Set();
    }
    return new Set(Object.keys(parsed.ackCompletions ?? {}));
  } catch {
    blockers.push("status_state_store_corrupt");
    return new Set();
  }
}

/**
 * Collect redacted status. Returns {exitCode, status} where
 * exitCode is 0 when every scoped view was readable and 2 when
 * the report is degraded (blockers name why); config-invalid
 * (3) is the entrypoint's, before this runs. Disabled mode
 * makes no network call and reports local state only.
 */
export async function collectStatus({
  cfg, configPath, env = process.env, fetchImpl,
  journalReader = readJournalReadOnly, serverPort = null,
  inspector = null, aclPolicy = null, platform = process.platform,
  durabilityBinding = null, registry = null,
  bootstrapBlockers = [],
  now = () => Date.now(),
} = {}) {
  // Bootstrap resolution failures (unqualified helper pin,
  // digest mismatch, ...) degrade status with their codes
  // named, alongside the guard's own unavailable code.
  const blockers = [...bootstrapBlockers];
  let journal = null;
  let delivery = null;
  // Protected-path consumption (finding 10): committed config
  // and registry state are only reported trustworthy when the
  // guard verifies them; on Windows without the qualified
  // inspector/binding status stays degraded, never ready.
  let owned = null;
  let effectiveCfg = cfg;
  if (cfg.ownedRuntime) {
    const guard = createPathGuard({
      platform, inspector,
      aclPolicy: aclPolicy ?? (cfg.ownedRuntime.durability
        ? { ownerSid: cfg.ownedRuntime.durability.aclOwnerSid,
            allowSystem: cfg.ownedRuntime.durability.aclAllowSystem }
        : null),
      durability: durabilityBinding,
    });
    owned = { guardClaimable: guard.claimable,
      guardCode: guard.unavailableCode, configRevision: null,
      registryRevision: null };
    if (!guard.claimable) blockers.push(guard.unavailableCode);
    try {
      const committed = readCommittedConfig(
        cfg.ownedRuntime.stateRoot, { guard });
      owned.configRevision = committed?.revision ?? null;
      if (committed?.files["config.json"] && !cfg.composition) {
        // Operator config has no composition yet; the committed
        // final config names the journal namespace to report.
        effectiveCfg = validateRelayConfig(
          JSON.parse(committed.files["config.json"]), env);
      }
    } catch (err) {
      blockers.push(safeBlockerCode(err, "config_manifest_unreadable"));
    }
    if (registry) {
      const consumption = guard.assertRegistryConsumption({
        registryDir: join(cfg.ownedRuntime.stateRoot, "registry"),
        registry,
      });
      owned.registryRevision = consumption.revision ?? null;
      if (!consumption.ok) blockers.push(consumption.code);
    }
  }
  if (effectiveCfg.composition) {
    const read = journalReader({
      cfg: effectiveCfg, configPath, inspector, aclPolicy, platform,
    });
    if (read.ok) {
      const ackIds = readAckCompletionIds(
        effectiveCfg, configPath, blockers);
      delivery = deriveDeliveryCounts(read.records, ackIds);
      journal = Object.freeze({
        journalId: read.anchor.journalId,
        lastSeq: read.anchor.lastSeq,
        records: read.records.length,
        tornTailBytes: read.tornTailBytes,
        anchorMatchesTail: read.anchorMatchesTail,
      });
      if (read.tornTailBytes > 0) blockers.push("journal_recovery_required");
      if (!read.anchorMatchesTail) blockers.push("journal_anchor_behind_tail");
    } else {
      blockers.push(read.code);
    }
  } else {
    blockers.push("status_composition_missing");
  }

  let mailbox = null;
  const live = cfg.enabled && cfg.mode === "single_route";
  if (live) {
    const port = serverPort ?? statusServerPort(new RelayClient(cfg, {
      env, ...(fetchImpl ? { fetchImpl } : {}),
    }));
    try {
      const snapshot = await port.mailboxFence();
      mailbox = validateMailboxSnapshot(snapshot, cfg.recipientAgentId);
      if (mailbox === null) blockers.push("mailbox_fence_status_invalid");
    } catch (err) {
      blockers.push(safeBlockerCode(err, "status_server_unavailable"));
    }
  }

  const status = Object.freeze({
    schemaVersion: 1,
    kind: "local_node_daemon_status",
    timestampMs: now(),
    mode: cfg.mode,
    enabled: cfg.enabled,
    registrationId: cfg.registrationId ?? null,
    recipientAgentId: cfg.recipientAgentId,
    // Queued is the own-mailbox server count; claimed/submitted/
    // receipt/ACKed/in-doubt are local journal buckets. Null
    // means that scoped view was unavailable (see blockers),
    // never zero-filled.
    delivery: Object.freeze({
      queued: mailbox?.queued ?? null,
      claimed: delivery?.claimed ?? null,
      submitted: delivery?.submitted ?? null,
      receipt: delivery?.receipt ?? null,
      acked: delivery?.acked ?? null,
      settledUnacked: delivery?.settledUnacked ?? null,
      inDoubt: delivery?.inDoubt ?? null,
      held: delivery?.held ?? null,
      open: delivery?.open ?? null,
      total: delivery?.total ?? null,
    }),
    mailbox,
    journal,
    owned,
    blockers: Object.freeze([...new Set(blockers)]),
  });
  assertEvidenceRedacted(status, []);
  return { exitCode: status.blockers.length === 0 ? 0 : 2, status };
}
