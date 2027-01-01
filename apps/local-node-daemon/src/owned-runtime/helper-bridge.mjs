// Off-thread helper bridge + observed qualification reader
// (PR #133 finding 10). Qualification is an observation, not
// the config self-assertion it replaces: the exact helper
// bytes must hash to the pin, then the pinned helper's
// describe must match the required capability, both inside a
// worker thread, before the reader reports available or any
// observation op runs. Every op also runs in a worker (the
// helper transport spawnSyncs up to 30s), with a hard deadline
// that terminates the worker; the supervisor loop never blocks.
import { Worker } from "node:worker_threads";
import { scrubbedHelperEnv } from "../codex-b/clean-env.mjs";
import { Code, SeamError } from "../codex-b/contract.mjs";

export const HELPER_QUALIFY_TIMEOUT_MS = 10_000;
export const HELPER_OP_TIMEOUT_MS = 35_000;
const WORKER_URL = new URL("./helper-worker.mjs", import.meta.url);

let nextId = 1;

/**
 * One bounded worker request; deadline terminates the worker.
 * The caller promise settles at the deadline (bounded, never
 * widened), but termination is only a request, not proof of
 * exit: the worker may stay blocked in the helper's spawnSync
 * until the helper itself exits, holding its files/directory
 * meanwhile (Windows EPERM on cleanup). `settled` resolves
 * only when the worker's exit is observed — which also proves
 * the spawnSync helper exited — and `terminate()` requests
 * stop and returns that same proof promise. Cleanup that
 * touches helper files must await `settled`, never assume the
 * terminate request already shut anything down.
 */
function startHelperWorker(message, {
  codexHome, env = process.env, timeoutMs, workerFactory = null,
} = {}) {
  const worker = workerFactory
    ? workerFactory()
    : new Worker(WORKER_URL, {
      env: scrubbedHelperEnv(env, codexHome),
      execArgv: [],
    });
  const id = nextId++;
  let exited = false;
  let resolveSettled;
  const settled = new Promise((resolve) => {
    resolveSettled = resolve;
  });
  const terminate = () => {
    if (!exited) {
      try {
        void Promise.resolve(worker.terminate?.())
          .catch(() => {});
      } catch { /* exit event, not this call, is the proof */ }
    }
    return settled;
  };
  let finish;
  let rejectRequest;
  const promise = new Promise((resolve, reject) => {
    rejectRequest = reject;
    let done = false;
    finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      terminate();
      fn(value);
    };
    const timer = setTimeout(() => {
      finish(reject, new SeamError(Code.NATIVE_UNAVAILABLE, {
        provenNotSubmitted: message.op !== "observeReceipt",
      }));
    }, timeoutMs);
    timer.unref?.();
    worker.once("message", (reply) => {
      if (reply?.id !== id) return;
      if (reply.ok) finish(resolve, reply.result);
      else {
        finish(reject, new SeamError(
          reply.code ?? Code.NATIVE_UNAVAILABLE,
          { provenNotSubmitted: reply.provenNotSubmitted === true }));
      }
    });
    worker.once("error", () => finish(reject,
      new SeamError(Code.NATIVE_UNAVAILABLE, {
        provenNotSubmitted: message.op !== "observeReceipt",
      })));
    try {
      worker.postMessage({ ...message, id });
    } catch {
      finish(reject, new SeamError(Code.NATIVE_UNAVAILABLE, {
        provenNotSubmitted: message.op !== "observeReceipt",
      }));
    }
  });
  worker.once("exit", () => {
    exited = true;
    resolveSettled();
    // Exit before a reply (any code) fails the request closed;
    // exit after a reply is the expected termination proof.
    finish(rejectRequest, new SeamError(
      Code.NATIVE_UNAVAILABLE, {
        provenNotSubmitted: message.op !== "observeReceipt",
      }));
  });
  return { promise, settled, terminate };
}

export function runHelperWorker(message, options = {}) {
  const handle = startHelperWorker(message, options);
  handle.promise.settled = handle.settled;
  handle.promise.terminate = handle.terminate;
  return handle.promise;
}

/**
 * Rollout/process observation reader over the qualified helper.
 * Starts qualification eagerly (digest + observed describe in
 * a worker) and reports available:false with a stable blocker
 * until it passes, so claim gates reject before claim. Ops
 * await qualification, then run off-thread against the exact
 * current child record.
 */
export function createQualifiedHelperReader({
  cfg, getRecord, now = () => Date.now(), env = process.env,
  platform = process.platform,
  qualifyTimeoutMs = HELPER_QUALIFY_TIMEOUT_MS,
  opTimeoutMs = HELPER_OP_TIMEOUT_MS,
  workerFactory = null,
}) {
  const owned = cfg.ownedRuntime;
  const helper = owned.helper;
  const config = {
    helperPath: helper.path,
    codexHome: owned.codexHome,
    codexExecutable: owned.executable,
    workspaceCwd: owned.cwd,
    rolloutPath: helper.rolloutPath,
    homeIdentity: owned.homeIdentity,
    helperSha256: helper.sha256,
    platform,
  };
  let observedDescribe = null;
  let blocker = "helper_qualification_pending";
  let qualifyPromise = null;
  let closed = false;
  let closePromise = null;
  // Every live worker (qualification or op) is tracked until
  // its exit is observed, so close() can prove shutdown
  // instead of assuming a terminate request took effect.
  const active = new Set();
  const runTracked = (message, options) => {
    const handle = startHelperWorker(message, options);
    active.add(handle);
    void handle.settled.then(() => active.delete(handle));
    return handle.promise;
  };

  const qualify = () => {
    if (observedDescribe) return Promise.resolve(observedDescribe);
    if (closed) {
      return Promise.reject(new SeamError(
        Code.NATIVE_UNAVAILABLE, { provenNotSubmitted: true }));
    }
    qualifyPromise ??= (async () => {
      try {
        const result = await runTracked(
          { kind: "qualify", config },
          { codexHome: owned.codexHome, env,
            timeoutMs: qualifyTimeoutMs, workerFactory });
        if (result?.blocker || !result?.describe) {
          blocker = result?.blocker ?? "helper_describe_unavailable";
          throw new SeamError(blocker, { provenNotSubmitted: true });
        }
        observedDescribe = Object.freeze({
          ...result.describe,
          ops: Object.freeze([...result.describe.ops]),
        });
        blocker = null;
        return observedDescribe;
      } catch (err) {
        if (blocker === "helper_qualification_pending") {
          blocker = err?.code ?? "helper_describe_unavailable";
        }
        qualifyPromise = null;
        throw err;
      }
    })();
    return qualifyPromise;
  };
  // Eager qualification before any claim; rejection is stored
  // as the blocker, never an unhandled rejection.
  void qualify().catch(() => {});

  const op = async (name, args) => {
    await qualify();
    if (closed) {
      throw new SeamError(Code.NATIVE_UNAVAILABLE,
        { provenNotSubmitted: true });
    }
    const launchRecord = getRecord?.() ?? null;
    const record = launchRecord?.child ?? null;
    // Observe the home the leased profile resolved to, not
    // the top-level default home.
    const leaseHome = launchRecord?.lease ?? null;
    const opConfig = leaseHome?.codexHome
      ? { ...config, codexHome: leaseHome.codexHome,
          homeIdentity: leaseHome.homeIdentity,
          rolloutPath: leaseHome.rolloutPath ??
            config.rolloutPath }
      : config;
    try {
      return await runTracked(
        { kind: "op", op: name, args, nowMs: now(),
          record: record
            ? { pid: record.pid,
              creationIdentity: record.creationIdentity }
            : null,
          config: { ...opConfig, observedDescribe } },
        { codexHome: opConfig.codexHome, env,
          timeoutMs: opTimeoutMs, workerFactory });
    } catch (err) {
      // A replaced/unreadable helper loses qualification; the
      // next op must re-observe describe before use.
      if (err?.code === Code.NATIVE_UNAVAILABLE ||
          String(err?.code ?? "").startsWith("helper_")) {
        observedDescribe = null;
        blocker = err.code;
        qualifyPromise = null;
      }
      throw err;
    }
  };

  return Object.freeze({
    get available() { return observedDescribe !== null && !closed; },
    get blocker() { return blocker; },
    get observedDescribe() { return observedDescribe; },
    qualify,
    describe: () => observedDescribe ??
      Object.freeze({ code: Code.NATIVE_UNAVAILABLE }),
    rolloutState: (args) => op("rolloutState", args),
    observeReceipt: (args) => op("observeReceipt", args),
    verifyProcess: (args) => op("verifyProcess", args),
    readThread: (args) => op("readThread", args),
    /**
     * Stop accepting work, terminate every live worker, and
     * resolve only once each worker's exit is observed (proof
     * the helper it may be blocked in has exited too). Safe
     * for production shutdown and for fixture cleanup alike;
     * callers that cannot await still get the closed flag
     * immediately. Idempotent.
     */
    close() {
      closed = true;
      closePromise ??= (async () => {
        await Promise.all([...active].map(
          (handle) => handle.terminate()));
      })();
      return closePromise;
    },
  });
}
