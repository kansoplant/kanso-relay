// `provision --setup <file>` CLI handler (plan v0.5 §7),
// kept out of the entrypoint so wiring stays minimal. Machine
// setup only: no runtime config is read, no session is
// spawned, no network call is made. On Windows with no
// injected native boundary, the qualified inspector /
// protected-create durability binding is resolved from the
// setup spec's helper pin + ACL owner (windows-bootstrap.mjs)
// before anything is created; an unqualified/mismatched pin
// fails closed and the incomplete result names the blocker.
// Exit 0 setup complete / 2 incomplete or refused (resumable
// from the setup manifest) / 3 setup spec unreadable or
// invalid. The one JSON result object printed carries the
// non-runtime setup manifest; the log line is metadata-only
// (state + blocker codes).
import { readFileSync } from "node:fs";
import { safeBlockerCode } from "../launcher/evidence.mjs";
import { bootstrapProvisionDeps }
  from "../launcher/windows-bootstrap.mjs";
import { runProvision } from "./provision.mjs";
import { validateSetupSpec } from "./setup-spec.mjs";

export function runProvisionCommand({
  setupPath, env = process.env, log, writeOutput, deps = {},
  overrides = {},
}) {
  let rawSpec;
  try {
    rawSpec = JSON.parse(readFileSync(setupPath, "utf8"));
  } catch {
    log({ event: "provision", state: "held", code: "setup_spec_unreadable" });
    return 3;
  }
  // Bootstrap resolution needs the validated pins; an invalid
  // spec skips resolution and runProvision below throws the
  // same coded spec error it always did.
  let effectiveDeps = deps;
  let bootstrapBlockers = [];
  let spec = null;
  try { spec = validateSetupSpec(rawSpec); } catch { spec = null; }
  if (spec) {
    const boot = bootstrapProvisionDeps(
      { spec, deps, env, overrides });
    effectiveDeps = boot.deps;
    bootstrapBlockers = boot.blockers;
  }
  let result;
  try {
    result = runProvision(rawSpec, { env, ...effectiveDeps });
  } catch (err) {
    log({
      event: "provision", state: "held",
      code: safeBlockerCode(err, "setup_spec_invalid"),
    });
    return 3;
  }
  const blockers = [...new Set(
    [...result.blockers, ...bootstrapBlockers])];
  const complete = result.complete && bootstrapBlockers.length === 0;
  writeOutput({
    kind: "local_node_daemon_provision_result",
    complete,
    resumed: result.resumed,
    blockers,
    manifest: result.manifest,
  });
  log({
    event: "provision",
    state: complete ? "setup_complete" : "setup_incomplete",
    blockers,
    recipientAgentId: result.manifest?.recipientAgentId,
  });
  return complete ? 0 : 2;
}
