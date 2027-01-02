// Machine-scoped account ownership catalog (PR #136
// P1-R2-4/P1-R2-5): the one durable boundary every config
// on this machine/user shares, so disjoint configs (other
// stateRoots, other groups) cannot each register the same
// canonical home / provider identity, and cannot each
// reserve the same recipient binding. The catalog root is
// derived from the OS user profile only — never from
// config, stateRoot or environment overrides a config
// could point elsewhere — and no unrelated home/auth is
// scanned: claims name only the account/group/stateRoot
// that registered them, the canonical home key, the
// redacted provider identity hash and, for a binding, the
// exact reservation. Claimable/qualified are untouched.
//
// Stale claims self-expire only on teardown proof: an
// identity/home claim is stale when its home is gone AND
// its registry record is gone (explicit remove/archive,
// deleted state); a binding claim is deleted on release/
// settlement, and otherwise goes stale only when its
// exact reservation is absent from the referenced
// registry AND the claim cannot be a publish still in
// flight (stateRoot torn down, owner proven dead, this
// same owner's failed publish, or the publish grace
// elapsed). An unresolved reservation therefore keeps
// its binding until settlement or conditional handoff,
// and a concurrent disjoint reserve cannot steal a
// binding whose group publish has not landed yet.
import fs from "node:fs";
import { homedir } from "node:os";
import path, { join } from "node:path";
import { randomUUID } from "node:crypto";
import { identityConflictFor }
  from "./account-identity.mjs";
import { STATE_FILE } from "./account-group-state.mjs";
import {
  ownerLiveness, withStateLocks,
} from "./account-state-lock.mjs";

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const isPlain = (v) => v !== null && typeof v === "object" &&
  !Array.isArray(v);
const isNonEmptyString = (v) =>
  typeof v === "string" && v !== "";
const clone = (v) => structuredClone(v);
// A binding claim precedes its group-state publish by
// milliseconds; this grace only covers a stalled publish
// before an absent reservation may be treated as stale.
const BINDING_CLAIM_PUBLISH_GRACE_MS = 30_000;

/**
 * The single catalog root for this OS user. Windows:
 * %USERPROFILE%\AppData\Local\KANSO Relay\...; macOS:
 * ~/Library/Application Support/KANSO Relay/...; other
 * POSIX: ~/.local/state/kanso-relay/... . Derived from
 * homedir() alone so every permitted config converges on
 * the same file; a missing/non-absolute profile fails
 * closed instead of inventing a per-config location.
 */
export function machineCatalogRoot({
  platform = process.platform, homeDir = homedir(),
} = {}) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (!isNonEmptyString(homeDir) ||
      !pathApi.isAbsolute(homeDir)) {
    fail("account_machine_catalog_unavailable");
  }
  const tail = ["local-node-daemon", "account-machine-catalog"];
  if (platform === "win32") {
    return pathApi.join(homeDir, "AppData", "Local",
      "KANSO Relay", ...tail);
  }
  if (platform === "darwin") {
    return pathApi.join(homeDir, "Library",
      "Application Support", "KANSO Relay", ...tail);
  }
  return pathApi.join(homeDir, ".local", "state",
    "kanso-relay", ...tail);
}

function emptyCatalog() {
  return { version: 1, revision: 0,
    identities: {}, homes: {}, bindings: {} };
}

function readCatalogFile(catalogPath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return emptyCatalog();
    fail("account_machine_catalog_invalid");
  }
  if (!isPlain(parsed) || parsed.version !== 1 ||
      !isPlain(parsed.identities) || !isPlain(parsed.homes) ||
      !isPlain(parsed.bindings)) {
    fail("account_machine_catalog_invalid");
  }
  return { ...emptyCatalog(), ...parsed };
}

// Referenced registry state, or null when it is gone.
// A corrupt/unreadable registry proves nothing: callers
// treat null-with-error as "claim stays live".
function readReferencedState(stateRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(
      join(stateRoot, STATE_FILE), "utf8"));
    return isPlain(parsed) ? { state: parsed } : { error: true };
  } catch (err) {
    return err?.code === "ENOENT" ? { missing: true }
      : { error: true };
  }
}

function identityClaimStale(claim) {
  if (!isPlain(claim) ||
      !isNonEmptyString(claim.canonicalHomeKey) ||
      !isNonEmptyString(claim.stateRoot)) return false;
  try {
    fs.lstatSync(claim.canonicalHomeKey);
    return false; // home still there: claim stands
  } catch { /* home gone: need registry proof too */ }
  const ref = readReferencedState(claim.stateRoot);
  if (ref.missing) return true;
  if (ref.error) return false;
  const record = ref.state.accounts?.[claim.accountId];
  if (!isPlain(record)) return true; // explicitly removed
  const hash = claim.providerIdentityHash ?? null;
  if (!hash) return false;
  return record.providerIdentityHash !== hash &&
    record.quotaSnapshot?.providerIdentityHash !== hash;
}

function bindingClaimStale(claim, { nowMs, ownerId }) {
  if (!isPlain(claim) ||
      !isNonEmptyString(claim.stateRoot) ||
      !isNonEmptyString(claim.reservationId)) return false;
  const ref = readReferencedState(claim.stateRoot);
  if (ref.error) return false; // corrupt registry: no proof
  if (ref.state && Object.values(ref.state.reservations ?? {})
      .some((r) => r?.reservationId === claim.reservationId)) {
    return false; // exact reservation still exists
  }
  // Reservation absent: stale only when this cannot be a
  // publish in flight (see header). Same-owner absence is
  // a failed publish or a release without cleanup — this
  // thread cannot be mid-publish while checking.
  try { fs.lstatSync(claim.stateRoot); }
  catch { return true; } // stateRoot torn down entirely
  if (ownerId && claim.owner?.ownerId === ownerId) return true;
  if (ownerLiveness(claim.owner) === "dead") return true;
  const claimedAtMs = claim.claimedAtMs;
  return !Number.isFinite(claimedAtMs) ||
    nowMs - claimedAtMs >= BINDING_CLAIM_PUBLISH_GRACE_MS;
}

function pruneStale(catalog, ctx) {
  let dirty = false;
  for (const [key, claim] of Object.entries(catalog.identities)) {
    if (identityClaimStale(claim)) {
      delete catalog.identities[key]; dirty = true;
    }
  }
  for (const [key, claim] of Object.entries(catalog.homes)) {
    if (identityClaimStale(claim)) {
      delete catalog.homes[key]; dirty = true;
    }
  }
  for (const [key, claim] of Object.entries(catalog.bindings)) {
    if (bindingClaimStale(claim, ctx)) {
      delete catalog.bindings[key]; dirty = true;
    }
  }
  return dirty;
}

function validateIdentityClaim(claim) {
  if (!isPlain(claim) ||
      !isNonEmptyString(claim.accountId) ||
      !isNonEmptyString(claim.groupId) ||
      !isNonEmptyString(claim.stateRoot) ||
      !isNonEmptyString(claim.canonicalHomeKey)) {
    fail("account_machine_catalog_claim_invalid");
  }
}

export class AccountMachineCatalog {
  #root; #ensureDir; #publishFile; #lockOpts; #now;
  #ownerId;

  constructor({ root, ensureDir, publishFile = null,
    lockOpts, now = () => Date.now() }) {
    if (!isNonEmptyString(root)) {
      fail("account_machine_catalog_unavailable");
    }
    this.#root = root;
    this.#ensureDir = ensureDir;
    this.#publishFile = publishFile;
    this.#lockOpts = lockOpts;
    this.#now = now;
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

  // Read-modify-publish under the catalog mutation lock.
  // Lock order is always group locks -> catalog lock (the
  // registry transacts groups first); no path takes a
  // group lock while holding this one.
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

  /**
   * Live (non-stale) claims, read without creating or
   * locking anything: atomic-rename publish means one
   * read is one whole revision. Selection/authority use
   * this; the claim transactions re-check under the lock.
   */
  liveClaims() {
    const catalog = readCatalogFile(this.#catalogPath);
    const live = (claims, stale) => Object.values(claims)
      .filter((claim) => isPlain(claim) && !stale(claim))
      .map(clone);
    const bindings = {};
    for (const [binding, claim] of
      Object.entries(catalog.bindings)) {
      if (isPlain(claim) &&
          !bindingClaimStale(claim, this.#staleCtx())) {
        bindings[binding] = clone(claim);
      }
    }
    return { identities: live(catalog.identities,
        identityClaimStale),
      homes: live(catalog.homes, identityClaimStale),
      bindings };
  }

  #identityConflict(catalog, candidate) {
    const existing = [
      ...Object.values(catalog.identities),
      ...Object.values(catalog.homes),
    ].filter(isPlain);
    // Same account/group in a disjoint config, a
    // different home, but the SAME provider identity is
    // still two homes for one identity:
    // identityConflictFor skips the candidate's own
    // account/group entry (fixed home within one config),
    // so the catalog checks that case explicitly. A moved
    // home whose old claim went stale was pruned above.
    for (const claim of existing) {
      if (candidate.providerIdentityHash &&
          claim.providerIdentityHash ===
            candidate.providerIdentityHash &&
          claim.accountId === candidate.accountId &&
          claim.groupId === candidate.groupId &&
          claim.canonicalHomeKey !==
            candidate.canonicalHomeKey) {
        return "duplicate_provider_identity";
      }
    }
    return identityConflictFor(candidate, existing);
  }

  #storeIdentity(catalog, claim, markDirty) {
    const stored = { ...claim,
      providerIdentityHash: claim.providerIdentityHash ?? null,
      inodeKey: claim.inodeKey ?? null,
      claimedAtMs: this.#now() };
    catalog.homes[claim.canonicalHomeKey] = stored;
    if (stored.providerIdentityHash) {
      catalog.identities[stored.providerIdentityHash] = stored;
    }
    markDirty();
  }

  #staleCtx() {
    return { nowMs: this.#now(), ownerId: this.#ownerId };
  }

  /**
   * Delete the binding claim matching one exact settled/
   * released reservation (by reservationId, or by
   * binding+launch+account+epoch for barrier settlement).
   * A replacement claim from a handoff never matches the
   * old attempt and is left standing.
   */
  releaseBindingClaim({ binding, reservationId = null,
    launchId = null, accountId = null, epoch = null }) {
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
      return { ok: matches };
    });
  }

  /**
   * Claim canonical home + provider identity for one
   * account, atomically against every other config's
   * claims. Same account/group/home refreshes its own
   * claim; any other owner refuses with the identity
   * conflict code and writes nothing for the candidate.
   */
  claimIdentity(claim) {
    validateIdentityClaim(claim);
    return this.#transact((catalog, markDirty) => {
      const conflict = this.#identityConflict(catalog, claim);
      if (conflict) return { ok: false, code: conflict };
      this.#storeIdentity(catalog, claim, markDirty);
      return { ok: true };
    });
  }

  /**
   * Claim identity/home AND recipient-binding ownership
   * for one exact reservation in a single transaction:
   * a second live launch for the same binding refuses
   * (binding_reserved) until the owner's reservation is
   * released/settled (claim goes stale) or a conditional
   * handoff approved in the same registry supersedes it
   * (allowBindingSupersede, same stateRoot only — a
   * foreign config's handoff never steals a binding).
   */
  claimReservation(claim, { allowBindingSupersede = false } = {}) {
    validateIdentityClaim(claim);
    if (!isNonEmptyString(claim.binding) ||
        !isNonEmptyString(claim.reservationId) ||
        !isNonEmptyString(claim.launchId)) {
      fail("account_machine_catalog_claim_invalid");
    }
    return this.#transact((catalog, markDirty) => {
      const conflict = this.#identityConflict(catalog, claim);
      if (conflict) return { ok: false, code: conflict };
      const existing = catalog.bindings[claim.binding];
      if (isPlain(existing) &&
          existing.reservationId !== claim.reservationId &&
          !(allowBindingSupersede &&
            existing.stateRoot === claim.stateRoot)) {
        return { ok: false, code: "binding_reserved" };
      }
      this.#storeIdentity(catalog, claim, markDirty);
      catalog.bindings[claim.binding] = {
        binding: claim.binding,
        reservationId: claim.reservationId,
        accountId: claim.accountId, groupId: claim.groupId,
        stateRoot: claim.stateRoot, launchId: claim.launchId,
        epoch: claim.epoch ?? null,
        owner: claim.owner ?? null, claimedAtMs: this.#now(),
      };
      markDirty();
      return { ok: true };
    });
  }
}
