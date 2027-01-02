// Redacted account-group status + quota snapshot recording
// (split from account-group-registry.mjs for ES-21):
// labels/states/quota/barrier attempts only — no homes, no
// provider identity, no reservation tokens. Recording a
// snapshot checks canonical home + provider identity
// atomically across all groups (P1-3) and claims both in
// the machine catalog (P1-R2-4), so a disjoint config
// registering the same home/identity refuses and
// quarantines the candidate; a changed login identity
// quarantines, never rebinds (§9.2).
import {
  normalizeQuotaSnapshot, quotaSnapshotBlocker,
} from "./account-groups.mjs";
import {
  accountHomeKey, groupStateRootKey, identityEntries,
} from "./account-group-selection.mjs";
import {
  canonicalHomeKey, identityConflictFor,
} from "./account-identity.mjs";
import { normalizeBarrier }
  from "./account-group-barrier.mjs";

const isNonEmptyString = (v) => typeof v === "string" && v !== "";
const fail = (code) => { const e = new Error(code); e.code = code; throw e; };

export function buildGroupStatus(ctx) {
  ctx.refresh();
  return Object.freeze(ctx.groups().map((group) => {
    const state = ctx.states.get(group.groupId);
    return Object.freeze({
      groupId: group.groupId, binding: group.binding,
      enabled: group.enabled, revision: state.revision,
      accounts: Object.freeze(group.accounts.map((account) => {
        const record = state.accounts[account.accountId] ?? {};
        const snapshot = record.quotaSnapshot ?? null;
        return Object.freeze({
          accountId: account.accountId, label: account.label,
          enabled: account.enabled,
          status: record.status ?? "login_required",
          reserved: Boolean(
            state.reservations[account.accountId]),
          quotaRemainingPercent:
            snapshot?.remainingPercent ?? null,
          quotaObservedAtMs: snapshot?.observedAtMs ?? null,
          quotaFresh: snapshot !== null &&
            quotaSnapshotBlocker(snapshot, ctx.now(),
              account.accountId) === null,
        });
      })),
      barriers: Object.freeze(Object.values(state.barriers)
        .map((b) => {
          const barrier = normalizeBarrier(state, b.binding);
          return Object.freeze({
            binding: barrier.binding, state: barrier.state,
            attempts: Object.freeze(barrier.attempts.map(
              (a) => Object.freeze({
                attemptId: a.attemptId, launchId: a.launchId,
                accountId: a.accountId, epoch: a.epoch,
                reason: a.reason,
                processOwnership: a.processOwnership }))),
            handoff: barrier.handoff ? Object.freeze({
              toAccountId: barrier.handoff.toAccountId,
              toLaunchId: barrier.handoff.toLaunchId,
              toEpoch: barrier.handoff.toEpoch,
              claimedLaunchId:
                barrier.handoff.claimedLaunchId ?? null,
            }) : null,
          });
        })),
    });
  }));
}

/** Restore a quarantined account once no barrier attempt
 * for it remains; status re-derives from quota snapshot. */
export function restoreAccountStatus(state, accountId, nowMs) {
  const remaining = Object.values(state.barriers ?? {})
    .flatMap((b) => normalizeBarrier(state, b.binding)
      ?.attempts ?? [])
    .some((a) => a.accountId === accountId);
  if (remaining) return;
  const record = state.accounts[accountId];
  if (!record || record.status !== "quarantined") return;
  // An identity/home quarantine (quarantineReason set) is
  // not settlement quarantine: exit/reconciliation of a
  // barrier attempt must never silently rebind it.
  if (record.quarantineReason) return;
  const blocker = quotaSnapshotBlocker(
    record.quotaSnapshot ?? null, nowMs, accountId);
  record.status = blocker === null ? "ready"
    : blocker === "quota_exhausted" ? "exhausted"
    : "login_required";
  delete record.quarantineReason;
}

/**
 * Record a probe snapshot at the registry boundary, inside
 * the all-group transaction (latest revision re-read under
 * the mutation locks), so no concurrent reader can
 * register a duplicate canonical home / provider identity.
 */
export function recordQuotaSnapshotTx(ctx, group, rawSnapshot) {
  const snapshot = normalizeQuotaSnapshot(rawSnapshot);
  const account = group.accounts.find(
    (a) => a.accountId === snapshot?.accountId);
  if (!account) fail("account_unknown");
  return ctx.transact(ctx.groups(), () => {
    const state = ctx.states.get(group.groupId);
    const record = ctx.accountState(state, account.accountId);
    const quarantine = (reason) => {
      record.status = "quarantined";
      record.quarantineReason = reason;
      ctx.markDirty(group);
      return { ok: false, code: reason, status: "quarantined" };
    };
    const home = accountHomeKey(account, ctx.platform);
    if (isNonEmptyString(snapshot.canonicalHomeKey) &&
        canonicalHomeKey(snapshot.canonicalHomeKey,
          ctx.platform) !== home.canonicalHomeKey) {
      return quarantine("account_home_mismatch");
    }
    const hash = isNonEmptyString(snapshot.providerIdentityHash)
      ? snapshot.providerIdentityHash : null;
    if (hash && record.providerIdentityHash &&
        record.providerIdentityHash !== hash) {
      return quarantine("provider_identity_mismatch");
    }
    if (snapshot.identityVerdict === "mismatch_quarantine") {
      return quarantine("provider_identity_mismatch");
    }
    const conflict = identityConflictFor(
      { accountId: account.accountId, groupId: group.groupId,
        binding: group.binding,
        ...groupStateRootKey(group, ctx.platform),
        ...home, providerIdentityHash: hash },
      identityEntries(ctx.groups(), ctx.states, ctx.platform));
    if (conflict) return quarantine(conflict);
    // Machine-scoped claim (P1-R2-4): identity uniqueness
    // is not bounded by this config's groups. The catalog
    // transaction serializes against every other config;
    // a foreign owner quarantines this candidate instead
    // of letting both configs select the same identity.
    if (!ctx.machineCatalog) {
      fail("account_machine_catalog_unavailable");
    }
    const claim = ctx.machineCatalog.claimIdentity({
      accountId: account.accountId, groupId: group.groupId,
      binding: group.binding, stateRoot: group.stateRoot,
      canonicalHomeKey: home.canonicalHomeKey,
      inodeKey: home.inodeKey, providerIdentityHash: hash,
      owner: ctx.owner ?? null });
    if (!claim.ok) return quarantine(claim.code);
    if (hash) record.providerIdentityHash = hash;
    record.canonicalHomeKey = home.canonicalHomeKey;
    record.quotaSnapshot = snapshot;
    const blocker = quotaSnapshotBlocker(
      snapshot, ctx.now(), account.accountId);
    if (record.status !== "quarantined" &&
        record.status !== "disabled") {
      if (blocker === null) record.status = "ready";
      else if (blocker === "quota_exhausted") {
        record.status = "exhausted";
      } else if (blocker === "auth_required") {
        record.status = "login_required";
      }
    }
    ctx.markDirty(group);
    if (record.status === "quarantined") {
      return { ok: false, code: "account_quarantined",
        status: record.status };
    }
    return { ok: blocker === null, code: blocker,
      status: record.status };
  });
}
