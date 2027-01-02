// Lease-side delivery barrier + authority delegation
// (P1-2/P1-5, split from lease.mjs for ES-21): the
// reservation client owns the durable binding barrier and
// current-config authority; LeaseOwnership only forwards
// its exact lease identity. A client without the barrier
// surface fails closed — delivery uncertainty is never
// treated as settled by absence of a barrier port.
export function leaseAuthorityBlocker(client, facts) {
  return client.authorityBlocker?.(facts) ?? null;
}

export function markDeliveryUnresolved(client, leaseId, args) {
  if (!leaseId ||
      typeof client.markDeliveryUnresolved !== "function") {
    return { ok: false, code: "delivery_barrier_unavailable" };
  }
  return client.markDeliveryUnresolved({ leaseId, ...args });
}

export function settleDelivery(client, args) {
  if (typeof client.settleBarrier !== "function") {
    return { ok: false, code: "delivery_barrier_unavailable" };
  }
  return client.settleBarrier(args);
}

export function approveDeliveryHandoff(client, args) {
  if (typeof client.approveHandoff !== "function") {
    return { ok: false, code: "delivery_barrier_unavailable" };
  }
  return client.approveHandoff(args);
}

/** Rejected reservation receipt (no token) for settlement. */
export function rejectedReceipt(grant, reason, requestId, nowMs) {
  if (typeof grant?.leaseId !== "string" || !grant.leaseId) {
    return null;
  }
  const str = (v) => typeof v === "string" ? v : null;
  return { leaseId: grant.leaseId,
    accountId: str(grant.accountId), groupId: str(grant.groupId),
    epoch: Number.isSafeInteger(grant.epoch) ? grant.epoch : null,
    reason, requestId, sinceMs: nowMs,
    expiresAtMs: Number.isFinite(grant.expiresAtMs)
      ? grant.expiresAtMs : null };
}

/** Redacted lease status view: token is never exposed. */
export function buildLeaseSnapshot(f) {
  if (!f.lease) return null;
  return { leaseId: f.lease.leaseId,
    reservationId: f.lease.leaseId, epoch: f.lease.epoch,
    epochSource: "reservation", accountId: f.accountId,
    groupId: f.groupId, home: f.home, homeFacts: f.homeFacts,
    expiresAtMs: f.lease.expiresAtMs,
    renewAfterSeconds: f.lease.renewAfterSeconds,
    renewals: f.lease.renewals, healthy: f.healthy,
    failureCode: f.failureCode, activated: f.activated,
    quiescent: f.quiescent, childAttached: f.childAttached,
    unresolvedAcquire: f.unresolvedAcquire,
    rejectedLease: f.rejectedLease };
}
