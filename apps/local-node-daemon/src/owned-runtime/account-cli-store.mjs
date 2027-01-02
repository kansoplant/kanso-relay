// Account CLI store over config v2 (plan v0.7 §3/§6):
// the operator config file is the durable declaration of
// accountGroups; each group's registry state file carries
// runtime facts (status, provider identity hash, quota
// snapshot, reservations/barriers). readState merges both
// into the CLI core's state shape, redacted by the CLI
// itself; commit publishes the mutated groups back into
// the operator config only after the whole config
// re-validates (config v2, canonical-home isolation,
// declared account/home match), atomically through the
// guard when wired. A committed-config manifest is never
// edited here — the operator edits the operator config,
// the daemon commits its own final config at staging.
// Registry runtime state is read-only for the CLI: status
// derives from enabled + registry facts, so a CLI commit
// never races the supervisor's registry writes. Removing
// the declared current account refuses at validation
// until the operator re-declares accountId/codexHome.
import fs from "node:fs";
import { dirname, join, resolve } from "node:path";
import { validateRelayConfig } from "../relay/config.mjs";
import { canonicalPathKey } from "./account-groups.mjs";
import { canonicalizeAccountHome }
  from "./account-identity.mjs";
import { STATE_FILE } from "./account-group-state.mjs";

const fail = (code) => { const e = new Error(code); e.code = code; throw e; };

function readRegistryState(group) {
  try {
    const parsed = JSON.parse(fs.readFileSync(
      join(group.stateRoot, STATE_FILE), "utf8"));
    return parsed?.version === 1 &&
      parsed.groupId === group.groupId ? parsed : null;
  } catch { return null; }
}

// Registry snapshot (normalized selection shape) -> CLI
// quotaGate shape (probe shape); unknown stays unknown.
function cliQuotaSnapshot(snapshot, accountId, groupId,
  canonicalHomeKey) {
  if (!snapshot || typeof snapshot !== "object") return null;
  let windows = snapshot.windows ?? null;
  if (Array.isArray(windows)) {
    windows = {};
    for (const w of windows) {
      const name = w?.windowMinutes === 300 ? "primary"
        : w?.windowMinutes === 10_080 ? "secondary" : null;
      if (name && Number.isFinite(w.remainingPercent)) {
        windows[name] = {
          windowDurationMins: w.windowMinutes,
          usedPercent: 100 - w.remainingPercent,
          remainingPercent: w.remainingPercent,
          resetsAt: null };
      }
    }
  }
  return {
    accountId, groupId, canonicalHomeKey,
    status: snapshot.status === "quota_exhausted" ? "exhausted"
      : snapshot.status === "auth_required" ? "login_required"
        : snapshot.status,
    windows,
    remainingPercent: snapshot.remainingPercent ?? null,
    providerIdentityHash: snapshot.providerIdentityHash ?? null,
    probedAtMs: snapshot.probedAtMs ??
      snapshot.observedAtMs ?? null,
  };
}

export function createAccountCliStore({
  cfg, configPath, env = process.env, guard = null,
  platform = process.platform,
} = {}) {
  const owned = cfg?.ownedRuntime;
  if (!owned || !configPath) fail("account_groups_config_missing");
  const resolvedConfigPath = resolve(configPath);

  function readRawConfig() {
    let raw;
    try {
      raw = JSON.parse(
        fs.readFileSync(resolvedConfigPath, "utf8"));
    } catch { fail("daemon_config_unreadable"); }
    if (!raw?.ownedRuntime ||
        raw.ownedRuntime.version !== 2) {
      fail("account_cli_manifest_config_refused");
    }
    return raw;
  }

  async function readState() {
    // Re-read the operator config so consecutive CLI
    // invocations in one process see committed groups.
    const current = validateRelayConfig(readRawConfig(), env);
    const groups = current.ownedRuntime.accountGroups
      .map((group) => {
        const registry = readRegistryState(group);
        return {
          groupId: group.groupId, label: group.label,
          binding: group.binding, stateRoot: group.stateRoot,
          enabled: group.enabled,
          accounts: group.accounts.map((account) => {
            const record =
              registry?.accounts?.[account.accountId] ?? {};
            const reservation =
              registry?.reservations?.[account.accountId] ?? null;
            const barrier = Object.values(
              registry?.barriers ?? {})
              .some((b) => b.accountId === account.accountId &&
                b.state !== "settled");
            let canonicalHomeKey;
            try {
              canonicalHomeKey = canonicalizeAccountHome(
                account.home, { platform }).canonicalHomeKey;
            } catch {
              canonicalHomeKey =
                canonicalPathKey(account.home, { platform }).path;
            }
            const hash = record.providerIdentityHash ?? null;
            const status = !account.enabled ? "disabled"
              : record.status === "quarantined" ? "quarantined"
              : record.status === "exhausted" ? "exhausted"
              : hash ? "ready" : "login_required";
            return {
              accountId: account.accountId,
              label: account.label, home: account.home,
              canonicalHomeKey,
              providerIdentityHash: hash,
              identityRedacted: hash
                ? `id:${hash.slice(0, 8)}` : null,
              status, enabled: account.enabled,
              quotaSnapshot: cliQuotaSnapshot(
                record.quotaSnapshot, account.accountId,
                group.groupId, canonicalHomeKey),
              activeLaunchId: reservation?.launchId ?? null,
              unresolved: reservation?.state === "unresolved" ||
                barrier,
            };
          }),
        };
      });
    return { groups };
  }

  function publish(body) {
    if (guard?.publishFile) {
      guard.publishFile(resolvedConfigPath, body);
      return;
    }
    const tmp = `${resolvedConfigPath}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    const fd = fs.openSync(tmp, "r");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, resolvedConfigPath);
    try { fs.chmodSync(resolvedConfigPath, 0o600); } catch { /* fs */ }
  }

  async function commit(mutator) {
    const draft = await readState();
    mutator(draft); // throws -> nothing published
    const raw = readRawConfig();
    raw.ownedRuntime = {
      ...raw.ownedRuntime,
      accountGroups: draft.groups.map((group) => ({
        groupId: group.groupId,
        ...(group.label ? { label: group.label } : {}),
        binding: group.binding, stateRoot: group.stateRoot,
        enabled: group.enabled !== false,
        accounts: (group.accounts ?? []).map((account) => ({
          accountId: account.accountId, label: account.label,
          home: account.home, enabled: account.enabled !== false,
        })),
      })),
    };
    // Whole-config validation is the commit gate: group
    // isolation, canonical homes, declared account match.
    validateRelayConfig(raw, env);
    for (const group of draft.groups) {
      if (guard?.ensureProtectedDir) {
        guard.ensureProtectedDir(group.stateRoot);
      } else {
        fs.mkdirSync(group.stateRoot,
          { recursive: true, mode: 0o700 });
      }
    }
    publish(`${JSON.stringify(raw, null, 2)}\n`);
    return readState();
  }

  return Object.freeze({ readState, commit,
    configDir: dirname(resolvedConfigPath) });
}
