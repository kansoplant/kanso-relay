// Slice B account CLI (plan v0.7 §3/§6): group/account
// add/list/disable/enable/remove + redacted status over an
// in-memory store seam (slice A wires config v2 commit).
// Homes are real temp dirs; no login, no auth.json, no
// password anywhere.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAccountCli }
  from "../../src/owned-runtime/account-cli.mjs";
import { createPathGuard }
  from "../../src/owned-runtime/path-guard.mjs";

function harness(t, over = {}) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "kanso-acct-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  let state = { groups: [] };
  let seq = 0;
  const store = {
    readState: async () => structuredClone(state),
    commit: async (mutator) => {
      const draft = structuredClone(state);
      mutator(draft); // throws -> nothing published
      state = draft;
      return structuredClone(state);
    },
  };
  const cli = createAccountCli({ store,
    now: () => 1_800_000_000_000,
    mintId: (p) => `${p}-${++seq}`, ...over });
  return { cli, root, state: () => state };
}
const ok = async (cli, argv) => {
  const r = await cli.run(argv);
  assert.equal(r.exitCode, 0, `${argv.join(" ")}: ${r.stderr}`);
  return r;
};

test("group add/list: duplicate binding/stateRoot refuses", async (t) => {
  const { cli, root } = harness(t);
  const stateRoot = path.join(root, "grp-a");
  fs.mkdirSync(stateRoot);
  await ok(cli, ["group", "add", "--label", "Project A",
    "--binding", "relay-a", "--state-root", stateRoot]);
  const dup = await cli.run(["group", "add", "--label", "B",
    "--binding", "relay-a", "--state-root",
    path.join(root, "grp-b")]);
  assert.equal(dup.exitCode, 1);
  assert.equal(dup.stderr, "group_duplicate");
  const list = await ok(cli, ["group", "list", "--json"]);
  const groups = JSON.parse(list.stdout).groups;
  assert.equal(groups.length, 1);
  assert.equal(groups[0].binding, "relay-a");
});

test("account add: fresh home, login_required, no auth copied", async (t) => {
  const { cli, root, state } = harness(t);
  const stateRoot = path.join(root, "grp-a");
  fs.mkdirSync(stateRoot);
  await ok(cli, ["group", "add", "--label", "A",
    "--binding", "relay-a", "--state-root", stateRoot]);
  const groupId = state().groups[0].groupId;
  const added = await ok(cli, ["account", "add",
    "--group", groupId, "--label", "Main"]);
  assert.match(added.stdout, /status=login_required/);
  assert.match(added.stdout, /CODEX_HOME=/);
  const account = state().groups[0].accounts[0];
  assert.equal(account.status, "login_required");
  assert.equal(account.providerIdentityHash, null);
  assert.ok(fs.statSync(account.home).isDirectory());
  assert.deepEqual(fs.readdirSync(account.home), []);
  assert.ok(!JSON.stringify(state()).includes("password"));
  const missing = await cli.run(["account", "add",
    "--group", "grp-nope", "--label", "X"]);
  assert.equal(missing.stderr, "group_not_found");
});

test("account add: existing home dir is never adopted", async (t) => {
  const { cli, root, state } = harness(t);
  const stateRoot = path.join(root, "grp-a");
  fs.mkdirSync(path.join(stateRoot, "accounts", "acct-2"),
    { recursive: true });
  await ok(cli, ["group", "add", "--label", "A",
    "--binding", "relay-a", "--state-root", stateRoot]);
  const groupId = state().groups[0].groupId;
  // mintId sequence: grp-1, then acct-2 collides with the
  // pre-existing directory -> exclusive create refuses.
  const r = await cli.run(["account", "add",
    "--group", groupId, "--label", "Main"]);
  assert.equal(r.exitCode, 1);
  assert.equal(state().groups[0].accounts.length, 0);
});

test("account add: home appearing at creation boundary " +
  "is refused and preserved (guard path)", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX guard");
  const real = createPathGuard({});
  // Race: another owner creates the home (with marker) at
  // the exact creation boundary, before exclusive create.
  const guard = { ...real,
    createExclusiveDir: (p) => {
      fs.mkdirSync(p, { mode: 0o700 });
      fs.writeFileSync(path.join(p, "other-owner"), "x");
      return real.createExclusiveDir(p);
    } };
  const { cli, root, state } = harness(t, { guard });
  const stateRoot = path.join(root, "grp-a");
  fs.mkdirSync(stateRoot, { mode: 0o700 });
  await ok(cli, ["group", "add", "--label", "A",
    "--binding", "relay-a", "--state-root", stateRoot]);
  const groupId = state().groups[0].groupId;
  const r = await cli.run(["account", "add",
    "--group", groupId, "--label", "Main"]);
  assert.equal(r.exitCode, 1);
  assert.equal(r.stderr, "EEXIST");
  assert.equal(state().groups[0].accounts.length, 0);
  // Never adopted, never rolled back: marker survives.
  const home = path.join(stateRoot, "accounts", "acct-2");
  assert.equal(
    fs.readFileSync(path.join(home, "other-owner"), "utf8"),
    "x");
});

test("account add: failed registration rolls back only " +
  "the home it created (guard path)", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX guard");
  const guard = createPathGuard({});
  const { cli, root, state } = harness(t, { guard,
    canonicalize: () => {
      const e = new Error("commit_refused");
      e.code = "commit_refused"; throw e;
    } });
  const stateRoot = path.join(root, "grp-a");
  fs.mkdirSync(stateRoot, { mode: 0o700 });
  await ok(cli, ["group", "add", "--label", "A",
    "--binding", "relay-a", "--state-root", stateRoot]);
  const groupId = state().groups[0].groupId;
  const r = await cli.run(["account", "add",
    "--group", groupId, "--label", "Main"]);
  assert.equal(r.exitCode, 1);
  assert.equal(state().groups[0].accounts.length, 0);
  assert.ok(!fs.existsSync(
    path.join(stateRoot, "accounts", "acct-2")));
});

test("account add: home swapped after create is refused " +
  "and preserved, never adopted (guard path)", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX guard");
  const real = createPathGuard({});
  // Schedule: A is created+fenced, then swapped for foreign
  // B (non-empty marker) before registration verifies it.
  const guard = { ...real,
    createExclusiveDir: (p) => {
      const created = real.createExclusiveDir(p);
      fs.renameSync(p, `${p}-moved-a`);
      fs.mkdirSync(p, { mode: 0o700 });
      fs.writeFileSync(path.join(p, "foreign-marker"), "B");
      return created;
    } };
  const { cli, root, state } = harness(t, { guard });
  const stateRoot = path.join(root, "grp-a");
  fs.mkdirSync(stateRoot, { mode: 0o700 });
  await ok(cli, ["group", "add", "--label", "A",
    "--binding", "relay-a", "--state-root", stateRoot]);
  const groupId = state().groups[0].groupId;
  const r = await cli.run(["account", "add",
    "--group", groupId, "--label", "Main"]);
  assert.equal(r.exitCode, 1);
  assert.equal(r.stderr, "protected_path_replaced");
  assert.equal(state().groups[0].accounts.length, 0);
  const home = path.join(stateRoot, "accounts", "acct-2");
  assert.equal(fs.readFileSync(
    path.join(home, "foreign-marker"), "utf8"), "B");
});

test("account add: rollback after swap preserves foreign " +
  "home, never recursive-deletes it (guard path)", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX guard");
  const real = createPathGuard({});
  // Schedule: registration fails; between creation and
  // rollback the created home A is swapped for foreign B.
  const guard = { ...real,
    removeExclusiveDir: (p, ownership) => {
      fs.renameSync(p, `${p}-moved-a`);
      fs.mkdirSync(p, { mode: 0o700 });
      fs.writeFileSync(path.join(p, "foreign-marker"), "B");
      return real.removeExclusiveDir(p, ownership);
    } };
  const { cli, root, state } = harness(t, { guard,
    canonicalize: () => {
      const e = new Error("commit_refused");
      e.code = "commit_refused"; throw e;
    } });
  const stateRoot = path.join(root, "grp-a");
  fs.mkdirSync(stateRoot, { mode: 0o700 });
  await ok(cli, ["group", "add", "--label", "A",
    "--binding", "relay-a", "--state-root", stateRoot]);
  const groupId = state().groups[0].groupId;
  const r = await cli.run(["account", "add",
    "--group", groupId, "--label", "Main"]);
  assert.equal(r.exitCode, 1);
  assert.equal(state().groups[0].accounts.length, 0);
  const home = path.join(stateRoot, "accounts", "acct-2");
  assert.equal(fs.readFileSync(
    path.join(home, "foreign-marker"), "utf8"), "B");
});

test("disable/enable: status flips, quarantine cannot enable", async (t) => {
  const { cli, root, state } = harness(t);
  const stateRoot = path.join(root, "grp-a");
  fs.mkdirSync(stateRoot);
  await ok(cli, ["group", "add", "--label", "A",
    "--binding", "relay-a", "--state-root", stateRoot]);
  const groupId = state().groups[0].groupId;
  await ok(cli, ["account", "add", "--group", groupId,
    "--label", "Main"]);
  const accountId = state().groups[0].accounts[0].accountId;
  await ok(cli, ["account", "disable", "--account", accountId]);
  assert.equal(state().groups[0].accounts[0].status, "disabled");
  await ok(cli, ["account", "enable", "--account", accountId]);
  // No identity registered yet: back to login_required.
  assert.equal(state().groups[0].accounts[0].status,
    "login_required");
  const unknown = await cli.run(["account", "disable",
    "--account", "acct-nope"]);
  assert.equal(unknown.stderr, "account_not_found");
});

test("remove: archives by default, refuses active/unresolved", async (t) => {
  const { cli, root, state } = harness(t);
  const stateRoot = path.join(root, "grp-a");
  fs.mkdirSync(stateRoot);
  await ok(cli, ["group", "add", "--label", "A",
    "--binding", "relay-a", "--state-root", stateRoot]);
  const groupId = state().groups[0].groupId;
  await ok(cli, ["account", "add", "--group", groupId,
    "--label", "Main"]);
  const account = state().groups[0].accounts[0];
  const home = account.home;
  // Purge without Owner confirmation refuses.
  const purge = await cli.run(["account", "remove",
    "--account", account.accountId, "--purge"]);
  assert.equal(purge.stderr, "purge_not_confirmed");
  assert.ok(fs.existsSync(home));
  const removed = await ok(cli, ["account", "remove",
    "--account", account.accountId]);
  assert.match(removed.stdout, /archived=/);
  assert.equal(state().groups[0].accounts.length, 0);
  assert.ok(!fs.existsSync(home));
  const archived = fs.readdirSync(
    path.join(stateRoot, "archive"));
  assert.equal(archived.length, 1);
  assert.ok(archived[0].startsWith(account.accountId));
});

test("status: redacted, quota gate verdict, no hash/email", async (t) => {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "kanso-acct-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true }));
  const nowMs = 1_800_000_000_000;
  const hash = "a".repeat(64);
  const state = { groups: [{
    groupId: "grp-1", label: "A", binding: "relay-a",
    stateRoot: root, enabled: true,
    accounts: [{
      accountId: "acct-1", label: "Main",
      home: path.join(root, "home"),
      canonicalHomeKey: path.join(root, "home"),
      providerIdentityHash: hash, identityRedacted: "id:aaaaaaaa",
      status: "ready", enabled: true,
      activeLaunchId: "launch-1", unresolved: false,
      quotaSnapshot: { accountId: "acct-1", groupId: "grp-1",
        canonicalHomeKey: path.join(root, "home"),
        status: "available", remainingPercent: 80,
        providerIdentityHash: hash,
        identityVerdict: "match", probedAtMs: nowMs,
        windows: {
          primary: { windowDurationMins: 300, usedPercent: 20 },
          secondary: { windowDurationMins: 10080,
            usedPercent: 10 } } },
    }],
  }] };
  const cli = createAccountCli({ now: () => nowMs,
    store: { readState: async () => structuredClone(state),
      commit: async (m) => { m(state); return state; } } });
  const status = await ok(cli, ["status", "--json"]);
  assert.ok(!status.stdout.includes(hash));
  const view = JSON.parse(status.stdout).groups[0].accounts[0];
  assert.equal(view.identity, "id:aaaaaaaa");
  assert.equal(view.claimableQuota, true);
  assert.equal(view.active, true);
  // Active launch refuses remove through the real path.
  const r = await cli.run(["account", "remove",
    "--account", "acct-1"]);
  assert.equal(r.stderr, "account_in_use");
  // Unknown command is a clean refusal, never a throw.
  const bad = await cli.run(["account", "frobnicate"]);
  assert.equal(bad.exitCode, 1);
  assert.equal(bad.stderr, "cli_command_unknown");
});
