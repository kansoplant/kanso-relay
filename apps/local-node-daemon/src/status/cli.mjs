// `status --config <file>` CLI handler (plan v0.5 §7), kept
// out of the entrypoint so wiring stays minimal. Read-only
// scoped redacted report: no instance lock, no write
// composition, no GET /queue. Prints one JSON status object;
// exit 0 reported / 2 degraded (blockers name why) / 3 config
// invalid (handled by the entrypoint before this runs).
import { collectStatus } from "./status.mjs";

export async function runStatusCommand({
  cfg, configPath, env = process.env, fetchImpl, log, writeOutput,
  identity = {}, deps = {},
}) {
  let result;
  try {
    result = await collectStatus({
      cfg, configPath, env, fetchImpl, ...deps,
    });
  } catch {
    // Hard-coded reason only, as in preflight: an internal
    // throw's raw code is untrusted and never reaches the log.
    log({
      event: "status", state: "degraded",
      code: "status_unavailable", blockers: ["status_unavailable"],
      ...identity,
    });
    return 2;
  }
  writeOutput(result.status);
  log({
    event: "status",
    state: result.exitCode === 0 ? "reported" : "degraded",
    blockers: result.status.blockers,
    pending: result.status.mailbox?.queued,
    claimed: result.status.mailbox?.claimed,
    deadLetter: result.status.mailbox?.deadLetter,
    ...identity,
  });
  return result.exitCode;
}
