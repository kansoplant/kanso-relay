// Selection over account-group registry state (plan v0.7
// §4/§9.2, PR #136 P1-R2-4/P1-R2-5): the binding's group
// only, barrier first, a binding with a live owner never
// re-selected for a second launch, and identity-conflicted
// accounts never eligible — including conflicts claimed by
// another config in the machine catalog (machineClaims),
// even if a duplicate was written before the registry
// boundary enforced uniqueness. Pure over the caller's
// state snapshot (fresh read or locked transaction);
// persistence and locks live in the registry/catalog.
import {
  canonicalPathKey, groupForBinding, selectAccount,
} from "./account-groups.mjs";
import { normalizeBarrier } from "./account-group-barrier.mjs";
import {
  canonicalHomeKey, identityConflictFor,
} from "./account-identity.mjs";
import { deliveryHoldBlocks }
  from "./account-machine-delivery-hold.mjs";
import { canonicalStateRootKey }
  from "./account-owner-tuple.mjs";

/** Canonical-home key + inode for one declared account. */
export function accountHomeKey(account, platform) {
  const key = canonicalPathKey(account.home, { platform });
  return { canonicalHomeKey: canonicalHomeKey(key.path, platform),
    inodeKey: key.inodeKey };
}

/** Canonical stateRoot (authority namespace) key + inode:
 * nested/ancestor roots are different namespaces, symlink
 * aliases of one root collapse to the same owner tuple. */
export function groupStateRootKey(group, platform) {
  return canonicalStateRootKey(group?.stateRoot, platform);
}

/**
 * Every identity claim on this machine: declared accounts
 * plus orphan registry records (removed from config but not
 * yet cleared), hash from the record or its quota snapshot.
 * Identity is the non-secret provider hash; homes are
 * canonical paths. No auth material is read.
 */
export function identityEntries(groups, states, platform) {
  const entries = [];
  for (const group of groups) {
    const state = states.get(group.groupId);
    const declared = new Set();
    // Owner tuple (P1-R3-2): every entry names its
    // authority namespace + binding, not just labels.
    const owner = { binding: group.binding,
      ...groupStateRootKey(group, platform) };
    for (const account of group.accounts) {
      declared.add(account.accountId);
      const record = state.accounts[account.accountId] ?? {};
      entries.push({ accountId: account.accountId,
        groupId: group.groupId, ...owner,
        ...accountHomeKey(account, platform),
        providerIdentityHash: record.providerIdentityHash ??
          record.quotaSnapshot?.providerIdentityHash ?? null });
    }
    for (const [accountId, record] of
      Object.entries(state.accounts)) {
      if (declared.has(accountId)) continue;
      entries.push({ accountId, groupId: group.groupId,
        ...owner,
        canonicalHomeKey: record.canonicalHomeKey ?? null,
        inodeKey: null,
        providerIdentityHash: record.providerIdentityHash ??
          record.quotaSnapshot?.providerIdentityHash ?? null });
    }
  }
  return entries;
}

/**
 * Select one account for `binding` from `states`
 * (Map groupId -> registry state). A supplied snapshot
 * whose observed identity conflicts with another account's
 * claim also fences its account out of selection.
 */
export function selectFromStates({ groups, states, binding,
  snapshots = null, launchId = null, nowMs, platform,
  machineClaims = null }) {
  const group = groupForBinding(groups, binding);
  if (!group) return { ok: false, code: "account_group_unknown" };
  const state = states.get(group.groupId);
  // Barrier first (P1-2): an unresolved barrier blocks
  // every account; an approved handoff constrains
  // selection to its exact replacement account/epoch and
  // launch (a generic unnamed claim never passes).
  let onlyAccountId = null;
  for (const g of groups) {
    const barrier = normalizeBarrier(
      states.get(g.groupId), binding);
    if (!barrier) continue;
    const h = barrier.handoff;
    if (g.groupId === group.groupId &&
        barrier.state === "handoff_approved" && h &&
        (h.toLaunchId === null || launchId === h.toLaunchId) &&
        (state.epochByAccount[h.toAccountId] ?? 0) + 1 ===
          h.toEpoch) {
      onlyAccountId = h.toAccountId;
      continue;
    }
    return { ok: false, code: "reconciliation_barrier" };
  }
  // Binding ownership (P1-R2-5/P1-R3-1): any live
  // reservation here, a live machine process claim, or a
  // durable delivery hold from any config refuses a second
  // launch — verified exit deleting the process claim does
  // not reopen a binding whose delivery is unresolved. An
  // approved handoff in this registry (onlyAccountId
  // pinned, hold attempts all from this stateRoot) is the
  // one exception; a foreign hold never passes here.
  const holdBlocks = deliveryHoldBlocks(
    machineClaims?.deliveryHolds?.[binding], {
      allowSupersede: onlyAccountId !== null,
      stateRoot: group.stateRoot });
  const bindingOwned = holdBlocks ||
    machineClaims?.bindings?.[binding] ||
    groups.some((g) => Object.values(
      states.get(g.groupId).reservations ?? {})
      .some((r) => r?.binding === binding));
  if (holdBlocks ||
      (bindingOwned && onlyAccountId === null)) {
    return { ok: false, code: "binding_reserved" };
  }
  const entries = [
    ...identityEntries(groups, states, platform),
    ...(machineClaims?.identities ?? []),
    ...(machineClaims?.homes ?? []),
  ];
  const accountStates = new Map(Object.entries(state.accounts));
  let conflictCode = null;
  for (const account of group.accounts) {
    const entry = entries.find((e) =>
      e.accountId === account.accountId &&
      e.groupId === group.groupId);
    const supplied = snapshots?.get(account.accountId);
    const candidate = supplied?.providerIdentityHash
      ? { ...entry,
          providerIdentityHash: supplied.providerIdentityHash }
      : entry;
    // A supplied snapshot observing a different login than
    // the registered identity fences the account out too.
    // Owner-tuple conflicts (P1-R3-2) cover the rest: a
    // machine claim with the same account/group labels
    // under a different/nested stateRoot or changed
    // binding, or a moved home, is a foreign owner.
    const conflict = supplied?.providerIdentityHash &&
        entry.providerIdentityHash &&
        supplied.providerIdentityHash !== entry.providerIdentityHash
      ? "provider_identity_mismatch"
      : identityConflictFor(candidate, entries);
    if (conflict) {
      conflictCode ??= conflict;
      accountStates.set(account.accountId,
        { ...accountStates.get(account.accountId),
          status: "quarantined" });
    }
  }
  const snaps = snapshots ?? new Map(Object.entries(state.accounts)
    .map(([id, r]) => [id, r.quotaSnapshot]));
  const result = selectAccount({ group, nowMs, onlyAccountId,
    states: accountStates, snapshots: snaps,
    reservations: new Map(Object.entries(state.reservations)) });
  if (!result.ok && conflictCode &&
      result.code === "account_quarantined") {
    return { ok: false, code: conflictCode };
  }
  return result.ok
    ? { ...result, handoffApproved: onlyAccountId !== null,
        snapshot: structuredClone(result.snapshot) }
    : result;
}
