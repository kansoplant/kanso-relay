// Canonical account owner tuple (PR #136 P1-R3-2): an
// account/home/provider claim belongs to exactly one
// authority namespace — canonical stateRoot + binding +
// account/group + fixed canonical home/provider. The same
// account/group labels under a different or nested
// stateRoot, or a changed binding, are a foreign owner,
// never a refresh of the original claim. Symlink/junction
// aliases of one stateRoot collapse to the same canonical
// key (realpath + inode), so the exact same authority
// still refreshes. Pure path/key logic only: no auth
// material, no registry or catalog IO.
import { canonicalPathKey } from "./account-groups.mjs";

const present = (v) => typeof v === "string" && v !== "";

/** Canonical stateRoot key + inode, or nulls when the
 * declared root is missing/malformed (proves nothing). */
export function canonicalStateRootKey(stateRoot, platform) {
  if (!present(stateRoot)) {
    return { canonicalStateRootKey: null,
      stateRootInodeKey: null };
  }
  const key = canonicalPathKey(stateRoot, { platform });
  return { canonicalStateRootKey: key.path,
    stateRootInodeKey: key.inodeKey };
}

/** Claim/entry with its canonical stateRoot key filled
 * in. Stored keys are kept unless `derive` forces the
 * catalog to re-derive from the raw stateRoot instead of
 * trusting a caller-supplied key; legacy claims without a
 * stored key derive from their recorded stateRoot. */
export function withCanonicalStateRoot(claim, platform,
  derive = false) {
  if (!derive && present(claim?.canonicalStateRootKey)) {
    return claim;
  }
  return { ...claim,
    ...canonicalStateRootKey(claim?.stateRoot, platform) };
}

/** Same authority namespace: canonical root path equal,
 * or same directory inode (alias/bind-mount spellings).
 * Nested/ancestor roots are different namespaces. */
export function sameCanonicalStateRoot(a, b) {
  return present(a?.canonicalStateRootKey) &&
    present(b?.canonicalStateRootKey) &&
    (a.canonicalStateRootKey === b.canonicalStateRootKey ||
      (present(a.stateRootInodeKey) &&
        a.stateRootInodeKey === b.stateRootInodeKey));
}

const sameHome = (a, b) =>
  present(a?.canonicalHomeKey) &&
  present(b?.canonicalHomeKey) &&
  (a.canonicalHomeKey === b.canonicalHomeKey ||
    (present(a.inodeKey) && a.inodeKey === b.inodeKey));

/**
 * Is `claim` the exact owner-tuple claim for `candidate`
 * (same canonical stateRoot + binding + account/group +
 * home, provider fixed)? A candidate that could not
 * observe the provider still matches a claim that did; a
 * claim with no provider yet does not match an observed
 * one, so the caller adopts/refreshes it atomically.
 */
export function exactIdentityClaim(claim, candidate) {
  return claim?.accountId === candidate.accountId &&
    claim?.groupId === candidate.groupId &&
    claim?.binding === candidate.binding &&
    sameCanonicalStateRoot(claim, candidate) &&
    sameHome(claim, candidate) &&
    (candidate.providerIdentityHash == null
      ? true
      : claim.providerIdentityHash ===
          candidate.providerIdentityHash);
}

/**
 * May `candidate` take/refresh the existing recipient
 * binding claim? The exact same reservation tuple
 * refreshes; an approved conditional handoff supersedes
 * only inside the same canonical stateRoot; a copied
 * reservationId under any other tuple is foreign.
 */
export function bindingClaimOwnedBy(existing, candidate,
  supersede = false) {
  if (existing.reservationId !== candidate.reservationId) {
    return supersede &&
      sameCanonicalStateRoot(existing, candidate);
  }
  const fixed = (a, b) => a == null || b == null || a === b;
  return existing.accountId === candidate.accountId &&
    existing.groupId === candidate.groupId &&
    existing.launchId === candidate.launchId &&
    (existing.epoch ?? null) === (candidate.epoch ?? null) &&
    sameCanonicalStateRoot(existing, candidate) &&
    fixed(existing.canonicalHomeKey,
      candidate.canonicalHomeKey) &&
    fixed(existing.providerIdentityHash,
      candidate.providerIdentityHash ?? null);
}
