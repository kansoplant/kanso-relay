// `provision --setup <file>` CLI handler (plan v0.5 §7),
// kept out of the entrypoint so wiring stays minimal. Machine
// setup only: no runtime config is read, nothing is spawned, no
// network call is made. Exit 0 setup complete / 2 incomplete or
// refused (resumable from the setup manifest) / 3 setup spec
// unreadable or invalid. The one JSON result object printed
// carries the non-runtime setup manifest; the log line is
// metadata-only (state + blocker codes).
import { readFileSync } from "node:fs";
import { safeBlockerCode } from "../launcher/evidence.mjs";
import { runProvision } from "./provision.mjs";

export function runProvisionCommand({
  setupPath, env = process.env, log, writeOutput, deps = {},
}) {
  let rawSpec;
  try {
    rawSpec = JSON.parse(readFileSync(setupPath, "utf8"));
  } catch {
    log({ event: "provision", state: "held", code: "setup_spec_unreadable" });
    return 3;
  }
  let result;
  try {
    result = runProvision(rawSpec, { env, ...deps });
  } catch (err) {
    log({
      event: "provision", state: "held",
      code: safeBlockerCode(err, "setup_spec_invalid"),
    });
    return 3;
  }
  writeOutput({
    kind: "local_node_daemon_provision_result",
    complete: result.complete,
    resumed: result.resumed,
    blockers: result.blockers,
    manifest: result.manifest,
  });
  log({
    event: "provision",
    state: result.complete ? "setup_complete" : "setup_incomplete",
    blockers: result.blockers,
    recipientAgentId: result.manifest?.recipientAgentId,
  });
  return result.complete ? 0 : 2;
}
