// Selected-account binding at reservation acquire (P1-6,
// split from supervisor.mjs for ES-21): the grant's
// account must resolve to its declared home in the exact
// group, and rotation must carry that account's own
// canonical/native home identity + account-home/reference
// facts — never the declared account's identities paired
// with another home. Anything unmapped/unresolved refuses
// pre-spawn; the caller marks the reservation rejected.
import { fail } from "./errors.mjs";

export function resolveEffectiveRequested(requested, lease) {
  const group = (requested.accountGroups ?? [])
    .find((g) => g.groupId === lease.groupId) ?? null;
  const declared = group?.accounts
    .find((a) => a.accountId === lease.accountId) ?? null;
  const entry = declared && declared.home === lease.home
    ? declared
    : (!requested.accountGroups &&
        lease.accountId === requested.accountId &&
        lease.home === requested.codexHome
      ? { accountId: lease.accountId, home: lease.home }
      : null);
  if (!entry) {
    fail("account_home_unmapped", lease.accountId ?? "unknown");
  }
  const facts = lease.homeFacts ?? null;
  const rotated = lease.accountId !== requested.accountId;
  const factsOk = facts &&
    facts.accountId === lease.accountId &&
    facts.groupId === lease.groupId &&
    facts.codexHome === entry.home &&
    facts.homeIdentity && facts.accountHomeIdentity &&
    facts.homeRef && facts.homeBareName &&
    (!rotated || (
      facts.homeIdentity !== requested.homeIdentity &&
      facts.accountHomeIdentity !==
        requested.accountHomeIdentity &&
      facts.homeRef !== requested.homeRef &&
      entry.home !== requested.codexHome)) &&
    (rotated || (
      facts.homeIdentity === requested.homeIdentity &&
      facts.accountHomeIdentity ===
        requested.accountHomeIdentity &&
      facts.homeRef === requested.homeRef));
  if (requested.accountGroups && !factsOk) {
    fail("account_home_identity_unresolved",
      lease.accountId ?? "unknown");
  }
  const { accountGroups, ...requestedFacts } = requested;
  void accountGroups;
  const effective = Object.freeze({ ...requestedFacts,
    accountId: lease.accountId, groupId: lease.groupId,
    codexHome: entry.home,
    ...(facts ? {
      homeIdentity: facts.homeIdentity,
      accountHomeIdentity: facts.accountHomeIdentity,
      homeRef: facts.homeRef,
      homeBareName: facts.homeBareName,
    } : {}) });
  return { entry, facts, effective };
}

export function leaseRecordFacts(lease, entry, facts, effective) {
  return {
    leaseId: lease.leaseId, reservationId: lease.leaseId,
    epoch: lease.epoch, accountId: lease.accountId,
    groupId: lease.groupId,
    homeIdentity: effective.homeIdentity,
    accountHomeIdentity: effective.accountHomeIdentity ?? null,
    homeRef: effective.homeRef ?? null,
    homeBareName: effective.homeBareName ?? null,
    canonicalHomeKey: facts?.canonicalHomeKey ?? null,
    nativeHomeIdentity: facts?.nativeHomeIdentity ?? null,
    providerIdentityHash: facts?.providerIdentityHash ?? null,
    rolloutPath: facts?.rolloutPath ?? null,
    codexHome: entry.home, activated: false,
  };
}
