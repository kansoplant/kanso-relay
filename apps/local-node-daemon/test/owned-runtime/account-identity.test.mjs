// Slice B canonical home + provider identity (plan v0.7
// §9.2): symlink aliases collapse to one key, duplicate
// home/identity/membership refuse across groups, identity
// is hashed and never stored raw. Simulated only.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertAccountRegistrable, canonicalHomeKey,
  canonicalizeAccountHome, checkAccountIdentityUniqueness,
  identityVerdict, providerIdentityFromAccountRead,
} from "../../src/owned-runtime/account-identity.mjs";

test("canonicalize: symlink alias resolves to the same key", (t) => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "kanso-acct-id-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const home = path.join(root, "home-a");
  fs.mkdirSync(home);
  const alias = path.join(root, "alias-a");
  fs.symlinkSync(home, alias, "dir");
  const direct = canonicalizeAccountHome(home);
  const viaAlias = canonicalizeAccountHome(alias);
  assert.equal(viaAlias.canonicalHomeKey,
    direct.canonicalHomeKey);
  // Registering the alias as a second account refuses.
  assert.throws(() => assertAccountRegistrable(
    { accountId: "acct-2", groupId: "grp-2",
      canonicalHomeKey: viaAlias.canonicalHomeKey,
      providerIdentityHash: null },
    [{ accountId: "acct-1", groupId: "grp-1",
      canonicalHomeKey: direct.canonicalHomeKey,
      providerIdentityHash: null }]),
    /duplicate_home/);
});

test("canonicalize: relative/missing/file homes fail closed", (t) => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "kanso-acct-id-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const file = path.join(root, "file");
  fs.writeFileSync(file, "x");
  assert.throws(() => canonicalizeAccountHome("relative/home"),
    /account_home_invalid/);
  assert.throws(
    () => canonicalizeAccountHome(path.join(root, "missing")),
    /account_home_unresolvable/);
  assert.throws(() => canonicalizeAccountHome(file),
    /account_home_not_directory/);
});

test("windows key: prefix/case/separator spellings collapse", () => {
  const a = canonicalHomeKey(
    "\\\\?\\C:\\State\\Grp\\Accounts\\Acct-1\\", "win32");
  const b = canonicalHomeKey(
    "c:/state/grp/accounts/acct-1", "win32");
  assert.equal(a, b);
  assert.notEqual(
    canonicalHomeKey("/State/Home", "linux"),
    canonicalHomeKey("/state/home", "linux"));
});

test("identity: hashed, case-insensitive, no raw email out", () => {
  const a = providerIdentityFromAccountRead({ account: {
    type: "chatgpt", email: "Owner@Example.com" } });
  const b = providerIdentityFromAccountRead({ account: {
    type: "chatgpt", email: " owner@example.com " } });
  assert.equal(a.kind, "identity");
  assert.equal(a.identityHash, b.identityHash);
  assert.ok(!JSON.stringify(a).includes("example.com"));
  const withId = providerIdentityFromAccountRead({ account: {
    type: "chatgpt", email: "owner@example.com",
    accountId: "acct-provider-1" } });
  assert.notEqual(withId.identityHash, a.identityHash);
});

test("identity: logged-out vs unobservable shapes", () => {
  assert.equal(providerIdentityFromAccountRead(
    { account: null, requiresOpenaiAuth: true }).kind,
    "login_required");
  for (const shape of [null, {}, { account: "x" },
    { account: { type: "apiKey" } },
    { account: { type: "chatgpt" } },
    { account: { type: "chatgpt", email: "not-an-email" } },
    { account: null, requiresOpenaiAuth: false }]) {
    assert.equal(providerIdentityFromAccountRead(shape).kind,
      "unobservable", JSON.stringify(shape));
  }
});

test("verdict: match/unregistered/mismatch/unobservable", () => {
  const observed = providerIdentityFromAccountRead({ account: {
    type: "chatgpt", email: "owner@example.com" } });
  assert.equal(identityVerdict({ registeredHash: null,
    observed }), "unregistered");
  assert.equal(identityVerdict({
    registeredHash: observed.identityHash, observed }), "match");
  assert.equal(identityVerdict({
    registeredHash: "f".repeat(64), observed }),
    "mismatch_quarantine");
  assert.equal(identityVerdict({ registeredHash: null,
    observed: { kind: "unobservable" } }), "unobservable");
  assert.equal(identityVerdict({ registeredHash: null,
    observed: { kind: "login_required" } }), "login_required");
});

test("uniqueness: identity/membership/malformed conflicts", () => {
  const entry = (over) => ({ accountId: "acct-1",
    groupId: "grp-1", canonicalHomeKey: "/h/1",
    providerIdentityHash: "a".repeat(64), ...over });
  assert.equal(checkAccountIdentityUniqueness(
    [entry(), entry({ accountId: "acct-2", groupId: "grp-2",
      canonicalHomeKey: "/h/2",
      providerIdentityHash: "b".repeat(64) })]).ok, true);
  // Same provider identity in another group refuses (§9.2).
  const dupId = checkAccountIdentityUniqueness(
    [entry(), entry({ accountId: "acct-2", groupId: "grp-2",
      canonicalHomeKey: "/h/2" })]);
  assert.equal(dupId.ok, false);
  assert.equal(dupId.conflicts[0].code,
    "duplicate_provider_identity");
  assert.deepEqual(dupId.conflicts[0].groupIds,
    ["grp-1", "grp-2"]);
  // Same accountId in two groups is duplicate membership.
  const dupMember = checkAccountIdentityUniqueness(
    [entry(), entry({ groupId: "grp-2",
      canonicalHomeKey: "/h/2",
      providerIdentityHash: null })]);
  assert.ok(dupMember.conflicts.some(
    (c) => c.code === "duplicate_membership"));
  // Malformed entries cannot prove isolation.
  const malformed = checkAccountIdentityUniqueness(
    [{ accountId: "acct-9" }]);
  assert.equal(malformed.ok, false);
  assert.equal(malformed.conflicts[0].code, "malformed_entry");
  // Unregistered (null) identities never collide.
  assert.equal(checkAccountIdentityUniqueness(
    [entry({ providerIdentityHash: null }),
     entry({ accountId: "acct-2", canonicalHomeKey: "/h/2",
       providerIdentityHash: null })]).ok, true);
});
