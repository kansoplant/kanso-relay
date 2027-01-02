// Machine catalog durable state (PR #136): root derivation,
// catalog file shape, stale-claim proof and claim validation,
// split from the transaction owner (ES-21/ES-22). Delivery
// holds are never pruned here; stale proof covers process /
// identity claims only.
import fs from "node:fs";
import { homedir } from "node:os";
import path, { join } from "node:path";
import { STATE_FILE } from "./account-group-state.mjs";
import { ownerLiveness } from "./account-state-lock.mjs";
import { stateHasDeliveryBarrier }
  from "./account-machine-delivery-hold.mjs";

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const isPlain = (v) => v !== null && typeof v === "object" &&
  !Array.isArray(v);
const isNonEmptyString = (v) =>
  typeof v === "string" && v !== "";
const BINDING_CLAIM_PUBLISH_GRACE_MS = 30_000;

/**
 * The single catalog root for this OS user (per-OS app
 * data dir under KANSO Relay), derived from homedir()
 * alone; a missing/non-absolute profile fails closed
 * instead of inventing a per-config location.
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

export function emptyCatalog() {
  return { version: 1, revision: 0, identities: {},
    homes: {}, bindings: {}, deliveryHolds: {} };
}

export function readCatalogFile(catalogPath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(catalogPath, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return emptyCatalog();
    fail("account_machine_catalog_invalid");
  }
  if (!isPlain(parsed) || parsed.version !== 1 ||
      !isPlain(parsed.identities) || !isPlain(parsed.homes) ||
      !isPlain(parsed.bindings) ||
      (parsed.deliveryHolds !== undefined &&
        !isPlain(parsed.deliveryHolds))) {
    fail("account_machine_catalog_invalid");
  }
  return { ...emptyCatalog(), ...parsed };
}

// Referenced registry state; corrupt/unreadable proves
// nothing (callers keep the claim live).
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

export function identityClaimStale(claim) {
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

export function bindingClaimStale(claim, { nowMs, ownerId }) {
  if (!isPlain(claim) ||
      !isNonEmptyString(claim.stateRoot) ||
      !isNonEmptyString(claim.reservationId)) return false;
  const ref = readReferencedState(claim.stateRoot);
  if (ref.error) return false; // corrupt registry: no proof
  // Unresolved delivery barrier in the referenced registry
  // keeps even a pre-hold claim live (P1-R3-1): absence/
  // owner-death/grace prove process exit, not settlement.
  if (ref.state &&
      stateHasDeliveryBarrier(ref.state, claim.binding)) {
    return false;
  }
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

export function pruneStale(catalog, ctx) {
  // deliveryHolds are never pruned (see header).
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

export function validateIdentityClaim(claim) {
  if (!isPlain(claim) ||
      !isNonEmptyString(claim.accountId) ||
      !isNonEmptyString(claim.groupId) ||
      !isNonEmptyString(claim.binding) ||
      !isNonEmptyString(claim.stateRoot) ||
      !isNonEmptyString(claim.canonicalHomeKey)) {
    fail("account_machine_catalog_claim_invalid");
  }
}


