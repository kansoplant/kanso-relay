// Selected-account home facts (P1-6, plan v0.7 §9.2):
// rotation must never pair account B's home with account
// A's identities. The declared current account keeps its
// operator-declared homeIdentity/accountHomeIdentity/
// homeRef/homeBareName, verified against that account's
// canonical home. Any other selected account resolves its
// own facts from its canonical home + native file identity
// (dev:ino of the realpath directory): homeIdentity is
// the native identity, accountHomeIdentity/homeRef/
// homeBareName are deterministic opaque derivations bound
// to group+account+canonical home+native identity, so
// they are stable across restarts, distinct per account,
// and change if the home is replaced. Resolution fails
// closed when the home does not exist, is not a directory,
// or has no native identity — registration never proceeds
// on unresolved or borrowed facts.
import fs from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import { canonicalizeAccountHome }
  from "./account-identity.mjs";

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };
const digest = (parts) => createHash("sha256")
  .update(parts.join("\0"), "utf8").digest("hex");

export function resolveAccountHomeFacts({
  group, account, declared = null, providerIdentityHash = null,
  platform = process.platform, statImpl = null,
} = {}) {
  if (!group?.groupId || !account?.accountId || !account?.home) {
    fail("account_home_identity_unresolved");
  }
  let canonical;
  try {
    canonical = canonicalizeAccountHome(account.home, { platform });
  } catch {
    fail("account_home_identity_unresolved");
  }
  let stat;
  try {
    stat = (statImpl ?? ((p) => fs.statSync(p, { bigint: true })))(
      canonical.canonicalHome);
  } catch {
    fail("account_home_identity_unresolved");
  }
  const dev = stat?.dev?.toString();
  const ino = stat?.ino?.toString();
  if (!dev || !ino || ino === "0") {
    fail("account_home_identity_unresolved");
  }
  const nativeHomeIdentity = `${dev}:${ino}`;
  const isDeclared = declared?.accountId === account.accountId;
  let facts;
  if (isDeclared) {
    // Declared labels bind only to the declared account at
    // its declared canonical home; any drift refuses.
    let declaredCanonical;
    try {
      declaredCanonical = canonicalizeAccountHome(
        declared.codexHome, { platform });
    } catch {
      fail("account_home_identity_unresolved");
    }
    if (declaredCanonical.canonicalHomeKey !==
        canonical.canonicalHomeKey ||
        !declared.homeIdentity ||
        !declared.accountHomeIdentity ||
        !declared.homeRef || !declared.homeBareName) {
      fail("account_home_identity_mismatch");
    }
    facts = {
      homeIdentity: declared.homeIdentity,
      accountHomeIdentity: declared.accountHomeIdentity,
      homeRef: declared.homeRef,
      homeBareName: declared.homeBareName,
    };
  } else {
    const seed = digest([
      "kanso-account-home/v1", group.groupId, account.accountId,
      canonical.canonicalHomeKey, nativeHomeIdentity]);
    facts = {
      homeIdentity: nativeHomeIdentity,
      accountHomeIdentity: `acct-home-${seed.slice(0, 32)}`,
      homeRef: `home-${seed.slice(32, 48)}`,
      homeBareName: `.codex-${seed.slice(48, 56)}`,
    };
    if (declared && (
        facts.homeIdentity === declared.homeIdentity ||
        facts.accountHomeIdentity ===
          declared.accountHomeIdentity ||
        facts.homeRef === declared.homeRef)) {
      fail("account_home_identity_mismatch");
    }
  }
  // Rollout observation follows the selected home: a
  // declared rollout path inside the declared home maps to
  // the same relative path inside the selected home; a
  // path elsewhere is not borrowed.
  let rolloutPath = null;
  if (declared?.rolloutPath && declared?.codexHome) {
    try {
      const declaredHome = canonicalizeAccountHome(
        declared.codexHome, { platform }).canonicalHome;
      const rel = relative(declaredHome, declared.rolloutPath);
      if (rel && !rel.startsWith(`..${sep}`) && rel !== ".." &&
          !isAbsolute(rel)) {
        rolloutPath = isDeclared
          ? declared.rolloutPath
          : `${canonical.canonicalHome}${sep}${rel}`;
      }
    } catch { rolloutPath = null; }
  }
  return Object.freeze({
    accountId: account.accountId, groupId: group.groupId,
    codexHome: canonical.canonicalHome,
    canonicalHome: canonical.canonicalHome,
    canonicalHomeKey: canonical.canonicalHomeKey,
    nativeHomeIdentity,
    providerIdentityHash: providerIdentityHash ?? null,
    rolloutPath,
    ...facts,
  });
}

/** Exact comparison of two resolved fact sets. */
export function sameHomeFacts(a, b) {
  if (!a || !b) return false;
  return ["accountId", "groupId", "codexHome",
    "canonicalHomeKey", "nativeHomeIdentity", "homeIdentity",
    "accountHomeIdentity", "homeRef", "homeBareName"]
    .every((k) => a[k] === b[k]);
}
