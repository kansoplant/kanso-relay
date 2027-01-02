// Entrypoint argument/config surface: command parsing and
// config loading, including committed-config consumption
// through the manifest commit pointer (plan v0.5 §4/§7).
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { validateRelayConfig } from "../relay/config.mjs";
import {
  CONFIG_MANIFEST_KIND, readCommittedConfig,
} from "../provision/finalize.mjs";
import { pathGuardFromDeps } from "./path-guard.mjs";

const COMMANDS = new Set(["provision", "check-config", "preflight",
  "status", "run-once", "run", "group", "account"]);

function fail(code) { const e = new Error(code); e.code = code; throw e; }

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.has(command)) fail("daemon_command_invalid");
  if (command === "group" || command === "account") {
    // Account CLI (plan v0.7 §6): group/account verb +
    // flags, --config extracted wherever it appears; the
    // remaining argv goes to the CLI core verbatim.
    const args = [...rest];
    let configPath = null;
    const idx = args.indexOf("--config");
    if (idx >= 0 && args[idx + 1]) {
      configPath = args[idx + 1];
      args.splice(idx, 2);
    }
    if (!configPath) fail("daemon_config_path_missing");
    if (args.length === 0) fail("daemon_args_invalid");
    return { command, configPath, setupPath: null,
      evidencePath: null, approveOutstandingCheckWrite: false,
      accountArgv: [command, ...args] };
  }
  let configPath = null;
  let setupPath = null;
  let evidencePath = null;
  let approveOutstandingCheckWrite = false;
  for (let i = 0; i < rest.length; i += 1) {
    if (command !== "provision" && rest[i] === "--config" && rest[i + 1]) {
      configPath = rest[i + 1]; i += 1;
    } else if (command === "provision" && rest[i] === "--setup" && rest[i + 1]) {
      setupPath = rest[i + 1]; i += 1;
    } else if (command === "preflight" && rest[i] === "--evidence" && rest[i + 1]) {
      evidencePath = rest[i + 1]; i += 1;
    } else if (["preflight", "run", "run-once"].includes(command) &&
        rest[i] === "--approve-outstanding-check-write") {
      approveOutstandingCheckWrite = true;
    } else fail("daemon_args_invalid");
  }
  if (command === "provision") {
    if (!setupPath) fail("daemon_setup_path_missing");
  } else if (!configPath) fail("daemon_config_path_missing");
  return {
    command, configPath, setupPath, evidencePath,
    approveOutstandingCheckWrite,
  };
}

/**
 * Load + validate a config file. `deps` carries the qualified
 * native boundary (ownedDeps: guard, or inspector/aclPolicy/
 * durabilityBinding/platform) for committed-config consumption:
 * the bootstrap guard is validated BEFORE the manifest is
 * consumed, and qualification never comes from the config file
 * itself — on Windows a manifest without qualified deps refuses
 * (windows_protected_path_unavailable /
 * windows_durability_unqualified) instead of loading unguarded,
 * and with qualified deps it loads through the guard.
 */
export function loadConfigFile(configPath, env = process.env, deps = {}) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch {
    fail("daemon_config_unreadable");
  }
  if (raw?.kind === CONFIG_MANIFEST_KIND) {
    // Committed config consumption: the manifest pointer at
    // <stateRoot>/config/manifest.json names the authoritative
    // revision; digests + protected paths verify before the
    // committed config.json is trusted.
    const stateRoot = dirname(dirname(resolve(configPath)));
    const guard = deps.guard ?? pathGuardFromDeps({ deps });
    if (guard.windows && !guard.claimable) {
      fail(guard.unavailableCode ??
        "windows_protected_path_unavailable");
    }
    try {
      guard.assertProtected(
        join(stateRoot, "config", "manifest.json"), "file");
    } catch (err) { fail(err?.code ?? "daemon_config_unreadable"); }
    let committed;
    try { committed = readCommittedConfig(stateRoot, { guard }); }
    catch (err) { fail(err?.code ?? "daemon_config_unreadable"); }
    if (!committed?.files["config.json"]) {
      fail("daemon_config_unreadable");
    }
    try { raw = JSON.parse(committed.files["config.json"]); }
    catch { fail("daemon_config_unreadable"); }
  }
  // The production config surface is versioned explicitly; the
  // in-code default exists only for legacy unit-test callers.
  if (!raw || typeof raw !== "object" || raw.version !== 1) {
    fail("relay_config_version_unsupported");
  }
  if (raw.mode === undefined) fail("relay_config_mode_missing");
  return validateRelayConfig(raw, env);
}
