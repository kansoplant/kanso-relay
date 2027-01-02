// Redacted supervisor status view for provision/status/CLI
// consumers (plan v0.5 §2/§4): requested facts labelled
// requested, accepted identity as thread hash + proof type
// only, reservation without token, approvals without raw params.
export function buildStatusView({ record, lease, broker, claimBlocker }) {
  if (!record) return { launched: false, claimable: false };
  const r = record;
  return {
    launched: true,
    launchId: r.launchId,
    localSessionSequence: r.localSessionSequence,
    agentId: r.agentId,
    state: r.state,
    claimable: claimBlocker === null,
    claimBlocker,
    requested: { model: r.requested.model,
      policy: r.requested.policy,
      accountId: r.requested.accountId,
      homeIdentity: r.requested.homeIdentity },
    // Selected account facts actually launched (rotation
    // may differ from the declared requested account).
    selected: r.lease ? {
      accountId: r.lease.accountId, groupId: r.lease.groupId,
      epoch: r.lease.epoch, codexHome: r.lease.codexHome,
      homeIdentity: r.lease.homeIdentity,
      accountHomeIdentity: r.lease.accountHomeIdentity,
      homeRef: r.lease.homeRef,
      homeBareName: r.lease.homeBareName,
      canonicalHomeKey: r.lease.canonicalHomeKey ?? null,
      nativeHomeIdentity: r.lease.nativeHomeIdentity ?? null,
    } : null,
    accepted: r.accepted ? {
      providerThreadRefHash: r.accepted.providerThreadRefHash,
      proofType: r.accepted.proof.type,
      effectiveSettings: r.accepted.proof.effectiveSettings,
    } : null,
    registration: r.registration,
    lease: lease?.snapshot() ?? null,
    pendingApprovals: broker?.pendingSnapshot() ?? [],
    failureCode: r.failureCode,
    // Unresolved settlement / delivery uncertainty are visible,
    // never hidden behind a terminal-looking state.
    settlement: r.settlement ?? null,
    deliveryBlock: r.deliveryBlock ?? null,
  };
}
