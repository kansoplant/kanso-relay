// Worker-thread entry for helper qualification + observation
// ops (PR #133 finding 10). The native helper transport uses
// spawnSync (outer guard 30s); running it here keeps that block
// off the supervisor event loop, so lease renewal and approval
// expiry timers keep firing while a slow helper runs. One
// worker per request: the bridge terminates it at the deadline.
// This worker receives paths/digests/record identity only, in a
// scrubbed environment; no credential rides into it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parentPort } from "node:worker_threads";
import { HelperNativeTransport }
  from "../codex-seam/helper-transport.mjs";
import { HELPER_ABI_VERSION, observeHelperDescribe }
  from "../launcher/helper-describe.mjs";

function qualify(config) {
  let digest;
  try {
    digest = `sha256:${createHash("sha256")
      .update(readFileSync(config.helperPath)).digest("hex")}`;
  } catch {
    return { blocker: "helper_missing", describe: null };
  }
  if (digest !== config.helperSha256) {
    return { blocker: "helper_hash_mismatch", describe: null };
  }
  // Digest matched first; only now may the pinned bytes run
  // their nonmutating describe op (bounded spawn in here).
  const observed = observeHelperDescribe({
    helperPath: config.helperPath,
    codexHome: config.codexHome,
    platform: config.platform,
    configAbiVersion: HELPER_ABI_VERSION,
    env: process.env,
  });
  return {
    blocker: observed.blocker,
    describe: observed.blocker === null ? observed.describe : null,
  };
}

async function runOp({ config, op, args, record, nowMs }) {
  const transport = new HelperNativeTransport({
    helperPath: config.helperPath,
    codexHome: config.codexHome,
    codexExecutable: config.codexExecutable,
    workspaceCwd: config.workspaceCwd,
    rolloutPath: config.rolloutPath,
    homeIdentity: config.homeIdentity,
    pid: record?.pid ?? 1,
    expectedProcess: {
      startTime: record?.creationIdentity ?? "",
      executable: config.codexExecutable,
    },
    qualified: true,
    helperSha256: config.helperSha256,
    observedDescribe: config.observedDescribe,
    now: () => nowMs,
  });
  if (!["rolloutState", "observeReceipt", "verifyProcess",
    "readThread"].includes(op)) {
    const e = new Error("native_unavailable");
    e.code = "native_unavailable";
    e.provenNotSubmitted = op !== "observeReceipt";
    throw e;
  }
  return transport[op](args);
}

parentPort.on("message", async (message) => {
  const { id, kind } = message;
  try {
    const result = kind === "qualify"
      ? qualify(message.config)
      : await runOp(message);
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({
      id, ok: false,
      code: typeof err?.code === "string"
        ? err.code : "native_unavailable",
      provenNotSubmitted: err?.provenNotSubmitted === true,
    });
  }
});
