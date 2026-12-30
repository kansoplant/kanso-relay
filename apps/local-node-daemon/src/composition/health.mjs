// Redacted composition health: counts + reason codes only
// (disposition contract §7, AC-01/AC-03). Metadata only — no
// payload, secret, path or URL can appear here.
import { pendingAckAttempts } from "./recovery.mjs";

function durabilityHealth(journal) {
  const caps = journal?.durabilityCapabilities?.();
  if (!caps) return null;
  const { platform, nativeAvailable, powerLossDurability,
    namespacePersistence } = caps;
  return { platform, nativeAvailable, powerLossDurability,
    namespacePersistence };
}

export function compositionHealth({
  heldReason, journalError, journal, sidecar, store, wrapper,
  adapterError, pool, keeper,
}) {
  const attempts = sidecar ? [...sidecar.attempts().values()] : [];
  const open = attempts.filter((a) => a.lastTransition !== "settled");
  return {
    heldReason,
    journalError,
    journalRecords: journal?.allRecords.length ?? 0,
    tornTailBytes: journal?.recovery.tornTailBytes ?? null,
    attemptsOpen: open.length,
    attemptsInDoubt: open.filter((a) => a.disposition === "in_doubt" ||
      a.lastTransition === "in_doubt").length,
    // AC-01: settled/delivered without a completion marker is
    // pending ACK even when no intent survived.
    ackPending: Boolean(store?.ackIntent()) || Boolean(
      sidecar && store && pendingAckAttempts(
        attempts, store, journal?.journalId).length > 0),
    // AC-03 wiring health, metadata only.
    adapterComposed: Boolean(wrapper),
    adapterError,
    nativeAvailable: wrapper ? wrapper.health().nativeAvailable : false,
    externalPoolWired: Boolean(pool),
    durability: durabilityHealth(journal),
    leaseKeeper: keeper.state
      ? {
          renewals: keeper.state.renewals,
          exhausted: keeper.state.exhausted,
          lastErrorCode: keeper.state.lastErrorCode,
        }
      : null,
  };
}
