// Narrow spawn grant (Owner-approved PR #131 hardening): every
// spawned child gets OS start variables only, a deterministic
// system PATH (never inherited), no daemon secret and no user
// profile unless the helper's implicit-home check needs it. The
// DPAPI reader spawns absolute system PowerShell, never a PATH
// lookup. Simulated env only; no real secret or home.
import assert from "node:assert/strict";
import test from "node:test";

import {
  minimalSpawnEnv, scrubbedHelperEnv,
} from "../../src/codex-b/clean-env.mjs";
import { readDpapiFile } from "../../src/launcher/credential-ref.mjs";

const AMBIENT = {
  SystemRoot: "C:\\Windows",
  WINDIR: "C:\\Windows",
  TEMP: "C:\\Temp",
  TMP: "C:\\Temp",
  COMSPEC: "C:\\Windows\\System32\\cmd.exe",
  PATHEXT: ".COM;.EXE;.BAT;.CMD",
  PATH: "C:\\attacker-writable;C:\\Windows\\System32",
  USERPROFILE: "C:\\Users\\simulated",
  HOME: "/home/simulated",
  LANG: "en_US.UTF-8",
  OPENAI_API_KEY: "simulated-secret",
  KANSO_NODE_TOKEN: "simulated-secret",
  RANDOM_AMBIENT: "x",
};

test("minimalSpawnEnv drops secrets, profile and inherited PATH", () => {
  const env = minimalSpawnEnv(AMBIENT);
  assert.equal(env.PATH, "C:\\Windows\\System32;C:\\Windows");
  assert.equal(env.SystemRoot, "C:\\Windows");
  for (const name of [
    "USERPROFILE", "HOME", "LANG", "OPENAI_API_KEY",
    "KANSO_NODE_TOKEN", "RANDOM_AMBIENT",
  ]) {
    assert.equal(Object.hasOwn(env, name), false, name);
  }
});

test("scrubbedHelperEnv pins homes, keeps profile only for implicit-home", () => {
  const env = scrubbedHelperEnv(AMBIENT, "C:\\simulated\\.codex-2");
  assert.equal(env.PATH, "C:\\Windows\\System32;C:\\Windows");
  assert.equal(env.CODEX_HOME, "C:\\simulated\\.codex-2");
  assert.equal(env.CODEX_SQLITE_HOME, "C:\\simulated\\.codex-2");
  assert.equal(env.USERPROFILE, "C:\\Users\\simulated");
  for (const name of [
    "LANG", "OPENAI_API_KEY", "KANSO_NODE_TOKEN", "RANDOM_AMBIENT",
  ]) {
    assert.equal(Object.hasOwn(env, name), false, name);
  }
});

test("DPAPI reader spawns absolute PowerShell with minimal env", () => {
  const calls = [];
  const value = readDpapiFile("C:\\simulated\\cred.dpapi", {
    platform: "win32",
    env: AMBIENT,
    spawn: (file, args, options) => {
      calls.push({ file, args, options });
      return {
        status: 0,
        stdout: Buffer.from("simulated-value").toString("base64"),
      };
    },
  });
  assert.equal(value, "simulated-value");
  assert.equal(
    calls[0].file,
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  );
  assert.equal(calls[0].options.cwd, "C:\\Windows\\System32");
  assert.equal(
    calls[0].options.env.PATH, "C:\\Windows\\System32;C:\\Windows");
  assert.equal(
    calls[0].options.env.KANSO_DPAPI_FILE,
    "C:\\simulated\\cred.dpapi",
  );
  for (const name of [
    "USERPROFILE", "HOME", "OPENAI_API_KEY", "KANSO_NODE_TOKEN",
  ]) {
    assert.equal(
      Object.hasOwn(calls[0].options.env, name), false, name);
  }
});

test("DPAPI reader fails closed without a system root", () => {
  assert.throws(
    () => readDpapiFile("C:\\simulated\\cred.dpapi", {
      platform: "win32",
      env: { PATH: "C:\\attacker-writable" },
      spawn: () => { throw new Error("must not spawn"); },
    }),
    /credential_reference_unresolved/,
  );
});
