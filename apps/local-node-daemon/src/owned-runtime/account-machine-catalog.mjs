// Machine-scoped account ownership catalog (PR #136
// P1-R2-4/P1-R2-5, P1-R3-1/P1-R3-2): one durable
// boundary every config on this machine/user shares.
// Ownership is the whole tuple — canonical stateRoot +
// binding + account/group + fixed home/provider — never
// labels alone. `bindings` is process ownership (deleted
// on verified exit/exact settlement); `deliveryHolds` is
// delivery ownership (removed only by exact canonical
// settlement, superseded only by exact same-registry
// handoff; pruning never erases it). Root derives from
// OS profile only; no unrelated home/auth is scanned.
// Claimable/qualified untouched.
import fs from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { identityConflictFor }
  from "./account-identity.mjs";
import {
  bindingClaimOwnedBy, sameCanonicalStateRoot,
  withCanonicalStateRoot,
} from "./account-owner-tuple.mjs";
import { withStateLocks }
  from "./account-state-lock.mjs";
import {
  bindingClaimStale, identityClaimStale, machineCatalogRoot,
  pruneStale, readCatalogFile, validateIdentityClaim,
} from "./account-machine-catalog-state.mjs";
export { machineCatalogRoot };
import {
  deliveryHoldBlocks, raiseDeliveryHoldIn,
  settleDeliveryHoldIn,
} from "./account-machine-delivery-hold.mjs";

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const isPlain = (v) => v !== null && typeof v === "object" &&
  !Array.isArray(v);
const isNonEmptyString = (v) =>
  typeof v === "string" && v !== "";
const clone = (v) => structuredClone(v);
export class AccountMachineCatalog {
  #root; #ensureDir; #publishFile; #lockOpts; #now;
  #ownerId; #platform;

  constructor({ root, ensureDir, publishFile = null,
    lockOpts, now = () => Date.now(),
    platform = process.platform }) {
    if (!isNonEmptyString(root)) {
      fail("account_machine_catalog_unavailable");
    }
    this.#root = root;
    this.#ensureDir = ensureDir;
    this.#publishFile = publishFile;
    this.#lockOpts = lockOpts;
    this.#now = now;
    this.#platform = platform;
    this.#ownerId = lockOpts?.owner?.ownerId ?? null;
  }


  get root() { return this.#root; }
  get #catalogPath() { return join(this.#root, "catalog.json"); }

  #publish(catalog) {
    catalog.revision = (catalog.revision ?? 0) + 1;
    const body = `${JSON.stringify(catalog, null, 2)}\n`;
    if (this.#publishFile) {
      this.#publishFile(this.#catalogPath, body);
      return;
    }
    const tmp = `${this.#catalogPath}.tmp-${process.pid}-` +
      randomUUID();
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    const fd = fs.openSync(tmp, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, this.#catalogPath);
  }

  // Read-modify-publish under the catalog lock; lock order
  // is always group locks -> catalog lock, never reverse.
  #transact(fn) {
    this.#ensureDir(this.#root);
    const lockPath = join(this.#root, "catalog.lock");
    return withStateLocks([lockPath], this.#lockOpts, () => {
      const catalog = readCatalogFile(this.#catalogPath);
      let dirty = pruneStale(catalog, this.#staleCtx());
      const result = fn(catalog, () => { dirty = true; });
      if (dirty) this.#publish(catalog);
      return result;
    });
  }

  // Live (non-stale) claims, lock-free: atomic-rename
  // publish makes one read one whole revision. Selection
  // uses this; claim transactions re-check under the lock.
  liveClaims() {
    const catalog = readCatalogFile(this.#catalogPath);
    const live = (claims, stale) => Object.values(claims)
      .filter((claim) => isPlain(claim) && !stale(claim))
      .map((claim) => clone(withCanonicalStateRoot(claim, this.#platform)));
    const bindings = {};
    for (const [binding, claim] of
      Object.entries(catalog.bindings)) {
      if (isPlain(claim) &&
          !bindingClaimStale(claim, this.#staleCtx())) {
        bindings[binding] =
          clone(withCanonicalStateRoot(claim, this.#platform));
      }
    }
    const deliveryHolds = {};
    for (const [binding, hold] of
      Object.entries(catalog.deliveryHolds ?? {})) {
      if (isPlain(hold)) deliveryHolds[binding] = clone(hold);
    }
    return { identities: live(catalog.identities,
        identityClaimStale),
      homes: live(catalog.homes, identityClaimStale),
      bindings, deliveryHolds };
  }

  #identityConflict(catalog, candidate) {
    // Owner-tuple verdict (P1-R3-2): same labels under a
    // different/nested root or changed binding conflict
    // exactly like a foreign account; only the exact tuple
    // refreshes. Stale claims were pruned in #transact.
    const existing = [
      ...Object.values(catalog.identities),
      ...Object.values(catalog.homes),
    ].filter(isPlain)
      .map((claim) => withCanonicalStateRoot(claim, this.#platform));
    return identityConflictFor(candidate, existing);
  }

  #storeIdentity(catalog, claim, markDirty) {
    // Fixed provider/inode: a refresh that could not
    // observe the identity never erases the exact owner's
    // registered hash (identityConflictFor already refused
    // a different observed hash for this tuple).
    const prior = catalog.homes[claim.canonicalHomeKey];
    const exactPrior = isPlain(prior) &&
      prior.accountId === claim.accountId &&
      prior.groupId === claim.groupId &&
      (!isNonEmptyString(prior.binding) ||
        prior.binding === claim.binding) &&
      sameCanonicalStateRoot(
        withCanonicalStateRoot(prior, this.#platform), claim);
    const stored = { ...claim,
      providerIdentityHash: claim.providerIdentityHash ??
        (exactPrior ? prior.providerIdentityHash ?? null
          : null),
      inodeKey: claim.inodeKey ??
        (exactPrior ? prior.inodeKey ?? null : null),
      claimedAtMs: this.#now() };
    catalog.homes[claim.canonicalHomeKey] = stored;
    if (stored.providerIdentityHash) {
      catalog.identities[stored.providerIdentityHash] = stored;
    }
    markDirty();
    return stored;
  }

  #staleCtx() {
    return { nowMs: this.#now(), ownerId: this.#ownerId };
  }

  /**
   * Delete the process claim matching one exact released
   * reservation (by reservationId), or, for barrier
   * settlement (attemptId given), the process claim
   * matching binding+launch+account+epoch AND that exact
   * attempt's delivery hold. A handoff replacement claim
   * never matches the old attempt and is left standing;
   * a clean release (no attemptId) never touches a hold.
   */
  releaseBindingClaim({ binding, reservationId = null,
    attemptId = null, launchId = null, accountId = null,
    epoch = null }) {
    if (!isNonEmptyString(binding)) return { ok: false };
    return this.#transact((catalog, markDirty) => {
      const claim = catalog.bindings[binding];
      const matches = isPlain(claim) &&
        (reservationId
          ? claim.reservationId === reservationId
          : claim.launchId === launchId &&
            claim.accountId === accountId &&
            claim.epoch === epoch);
      if (matches) {
        delete catalog.bindings[binding];
        markDirty();
      }
      const holdRemoved = attemptId !== null &&
        settleDeliveryHoldIn(catalog, binding,
          { attemptId, launchId, accountId, epoch });
      if (holdRemoved) markDirty();
      return { ok: matches || holdRemoved };
    });
  }

  /** Raise/refresh the durable delivery hold for exact
   * unresolved attempts (account-machine-delivery-hold). */
  raiseDeliveryHold({ binding, attempts }) {
    return this.#transact((catalog, markDirty) => {
      if (raiseDeliveryHoldIn(catalog, binding, attempts,
          this.#now())) markDirty();
      return { ok: true };
    });
  }

  // Claim home + identity atomically machine-wide; same
  // account/group/home refreshes, any other owner refuses.
  /** Claim home + provider identity atomically against
   * every config: only the exact owner tuple refreshes;
   * any other owner refuses duplicate_* (see header). */
  claimIdentity(claim) {
    validateIdentityClaim(claim);
    const candidate = withCanonicalStateRoot(claim, this.#platform, true);
    return this.#transact((catalog, markDirty) => {
      const conflict =
        this.#identityConflict(catalog, candidate);
      if (conflict) return { ok: false, code: conflict };
      this.#storeIdentity(catalog, candidate, markDirty);
      return { ok: true };
    });
  }

  /** Claim identity/home AND binding ownership for one
   * exact reservation in one transaction: a second live
   * launch refuses binding_reserved until release/
   * settlement or same-root conditional handoff
   * (allowBindingSupersede); a copied reservationId under
   * a different tuple refuses too. */
  claimReservation(claim, { allowBindingSupersede = false } = {}) {
    validateIdentityClaim(claim);
    if (!isNonEmptyString(claim.reservationId) ||
        !isNonEmptyString(claim.launchId)) {
      fail("account_machine_catalog_claim_invalid");
    }
    const candidate = withCanonicalStateRoot(claim, this.#platform, true);
    return this.#transact((catalog, markDirty) => {
      const conflict =
        this.#identityConflict(catalog, candidate);
      if (conflict) return { ok: false, code: conflict };
      const raw = catalog.bindings[candidate.binding];
      const existing = isPlain(raw)
        ? withCanonicalStateRoot(raw, this.#platform) : null;
      if (existing && !bindingClaimOwnedBy(
          existing, candidate, allowBindingSupersede)) {
        return { ok: false, code: "binding_reserved" };
      }
      // Delivery hold: verified exit may have deleted the
      // process claim above, but unresolved delivery still
      // owns the binding machine-wide. Only an exact
      // same-registry handoff reserve may supersede it.
      if (deliveryHoldBlocks(
          catalog.deliveryHolds?.[candidate.binding], {
            allowSupersede: allowBindingSupersede,
            stateRoot: candidate.stateRoot })) {
        return { ok: false, code: "binding_reserved" };
      }
      const stored =
        this.#storeIdentity(catalog, candidate, markDirty);
      catalog.bindings[candidate.binding] = {
        binding: candidate.binding,
        reservationId: candidate.reservationId,
        accountId: candidate.accountId,
        groupId: candidate.groupId,
        stateRoot: candidate.stateRoot,
        canonicalStateRootKey:
          candidate.canonicalStateRootKey,
        stateRootInodeKey: candidate.stateRootInodeKey,
        canonicalHomeKey: candidate.canonicalHomeKey,
        providerIdentityHash: stored.providerIdentityHash,
        launchId: candidate.launchId,
        epoch: candidate.epoch ?? null,
        owner: candidate.owner ?? null,
        claimedAtMs: this.#now(),
      };
      markDirty();
      return { ok: true };
    });
  }

}
