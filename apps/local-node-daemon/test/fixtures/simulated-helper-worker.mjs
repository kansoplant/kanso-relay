// Simulated helper worker for hosts that cannot exec the
// shebang helper script (Windows: production helper is a
// native .exe). Same message protocol as the production
// helper-worker.mjs — {kind:"qualify"|"op", config, ...} in,
// {id, ok, result|code} out — and the same production gates:
// digest first (unpinned bytes never run), observed describe
// validated by observeHelperDescribe, ops through the real
// HelperNativeTransport mapping/validation. The ONLY
// difference from production is spawn mechanics: the pinned
// simulated helper is a Node script, so it is spawned as
// `node <helperPath>` instead of exec'ing helperPath
// directly. That keeps digest/describe refusal and the
// bridge timer/worker contract exercised on Windows without
// claiming the native exe spawn path is proven — that stays
// a Gate 3 qualification item. Test fixture only; production
// never imports this file.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { parentPort } from "node:worker_threads";
import { HelperNativeTransport }
  from "../../src/codex-seam/helper-transport.mjs";
import { HELPER_ABI_VERSION, observeHelperDescribe }
  from "../../src/launcher/helper-describe.mjs";

/** Spawn the pinned simulated helper script, parse envelope. */
function runHelperScript(helperPath, request, env, timeoutMs) {
  const result = spawnSync(process.execPath, [helperPath], {
    input: JSON.stringify(request),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    cwd: dirname(helperPath),
    env,
  });
  if (result.error || result.status !== 0) {
    const e = new Error("native_unavailable");
    e.code = "native_unavailable";
    e.provenNotSubmitted = request.op !== "sendIfLoaded";
    throw e;
  }
  const envelope = JSON.parse(result.stdout.trim().split("\n").at(-1));
  if (!envelope?.ok) {
    const e = new Error(envelope?.code ?? "native_unavailable");
    e.code = envelope?.code ?? "native_unavailable";
    e.provenNotSubmitted = envelope?.provenNotSubmitted === true;
    throw e;
  }
  return envelope.result;
}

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
  const observed = observeHelperDescribe({
    helperPath: config.helperPath,
    codexHome: config.codexHome,
    platform: config.platform,
    configAbiVersion: HELPER_ABI_VERSION,
    env: process.env,
    runDescribe: ({ helperPath, env, timeoutMs }) =>
      runHelperScript(helperPath, { op: "describe" }, env, timeoutMs),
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
    // Spawn-mechanics seam only: envelope result/error shapes
    // are the helper protocol; transport validation above it
    // is the production code under test.
    testInjection: true,
    run: (request, env) =>
      runHelperScript(config.helperPath, request, env, 30_000),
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
