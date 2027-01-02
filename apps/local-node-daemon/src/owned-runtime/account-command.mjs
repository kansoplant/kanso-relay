// Entrypoint handler for group/account commands (plan
// v0.7 §6): account CLI core over the config-v2 store,
// redacted status included (`account status`). The guard
// is the same protected-path boundary the owned runtime
// uses; purge stays off unless explicitly confirmed
// through deps (Owner confirmation), never a CLI flag
// alone.
import { createAccountCli } from "./account-cli.mjs";
import { createAccountCliStore } from "./account-cli-store.mjs";
import { pathGuardFromDeps } from "./path-guard.mjs";
import { bootstrapOwnedDeps }
  from "../launcher/windows-bootstrap.mjs";

export async function runAccountCommand({
  cfg, configPath, env, log, identity, command,
  accountArgv, deps = {}, writeText,
}) {
  if (!cfg.ownedRuntime) {
    log({ event: "daemon_exit", state: "held",
      code: "account_groups_config_missing", ...identity });
    return 1;
  }
  // Windows: resolve the native boundary from config pins
  // exactly like the owned run path, so the CLI guard can
  // publish/create protected instead of failing closed after
  // plain-fs side effects.
  const boot = bootstrapOwnedDeps({ cfg, deps, env });
  const effectiveDeps = boot.deps;
  const guard = effectiveDeps.guard ?? pathGuardFromDeps({
    deps: effectiveDeps,
    aclPolicy: cfg.ownedRuntime.durability
      ? { ownerSid: cfg.ownedRuntime.durability.aclOwnerSid,
          allowSystem: cfg.ownedRuntime.durability.aclAllowSystem }
      : null,
  });
  const cli = createAccountCli({
    store: createAccountCliStore({ cfg, configPath, env, guard }),
    guard,
    allowPurge: deps.allowAccountPurge === true,
  });
  const argv = command === "account" && accountArgv[1] === "status"
    ? ["status", ...accountArgv.slice(2)]
    : accountArgv;
  const result = await cli.run(argv);
  if (result.stdout) writeText(`${result.stdout}\n`);
  if (result.stderr) writeText(`${result.stderr}\n`);
  return result.exitCode;
}
