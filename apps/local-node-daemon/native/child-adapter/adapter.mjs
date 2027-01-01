// Production child-adapter artifact entry (ADR-0051 format:
// one self-contained .mjs + pinned native .exe). Qualification
// builds the artifact tree from this file plus the pinned
// kanso-native-helper.exe, records the whole-tree manifest and
// only then may config mark the pin qualified. The native
// helper owns the child tree: CreateProcess suspended inside a
// kill-on-close Job Object, assignment verified before this
// entry ever sees a pid, resume only on supervisor order after
// the durable creation receipt. Control and child stdio cross
// the helper pipes as NDJSON envelopes (child_spawn.rs).
import { Buffer } from "node:buffer";
import { PassThrough, Writable } from "node:stream";
import { clearTimeout, setTimeout } from "node:timers";

const RECEIPT_TIMEOUT_MS = 10_000;
const CONTROL_TIMEOUT_MS = 10_000;

export function describe() {
  return {
    protocol: "kanso-child-adapter/1",
    abiVersion: 1,
    platform: "win32",
    capabilities: {
      createSuspended: true,
      jobObject: true,
      killOnClose: true,
      stdio: true,
      verifyExit: true,
    },
  };
}

function fail(code, detail) {
  const err = new Error(detail ? `${code}:${detail}` : code);
  err.code = code;
  err.detail = detail ?? null;
  return err;
}

function pickNativeExe(nativeArtifacts) {
  const exes = (nativeArtifacts ?? []).filter(
    (f) => typeof f?.path === "string" &&
      f.path.toLowerCase().endsWith(".exe"));
  const helper = exes.find((f) =>
    f.path.replaceAll("\\", "/").split("/").pop()
      .toLowerCase() === "kanso-native-helper.exe");
  if (helper) return helper.path;
  if (exes.length === 1) return exes[0].path;
  throw fail("child_adapter_unavailable", "native_exe_not_pinned");
}

export function createChildAdapter({ platform, nativeArtifacts, host }) {
  if (platform !== "win32") {
    throw fail("child_adapter_unavailable",
      `unsupported_platform_${platform}`);
  }
  const exePath = pickNativeExe(nativeArtifacts);
  return {
    async createSuspended(spec) {
      const helper = await host.spawnPinnedNative(exePath, [], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      return startChild(helper, spec);
    },
  };
}

function startChild(helper, spec) {
  const stdout = new PassThrough();
  const stderrChunks = [];
  let stderrBytes = 0;
  let buffer = "";
  let nextId = 1;
  let leaderExited = false;
  let helperExited = false;
  let resumed = false;
  let receiptSettled = false;
  const pending = new Map();
  let resolveReceipt;
  let rejectReceipt;
  const receipt = new Promise((resolve, reject) => {
    resolveReceipt = resolve;
    rejectReceipt = reject;
  });
  const receiptTimer = setTimeout(() => {
    if (!receiptSettled) {
      receiptSettled = true;
      rejectReceipt(fail("child_adapter_unavailable",
        "creation_receipt_timeout"));
    }
  }, RECEIPT_TIMEOUT_MS);

  const send = (frame) => {
    if (helperExited || !helper.stdin.writable) return false;
    return helper.stdin.write(`${JSON.stringify(frame)}\n`);
  };

  const settlePending = (err) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    pending.clear();
  };

  const onFrame = (frame) => {
    if (!receiptSettled) {
      receiptSettled = true;
      clearTimeout(receiptTimer);
      if (frame?.ok === true && frame.result) {
        resolveReceipt(frame.result);
      } else {
        rejectReceipt(fail("child_adapter_unavailable",
          frame?.code ?? "creation_refused"));
      }
      return;
    }
    if (frame?.k === "out" && typeof frame.data === "string") {
      stdout.write(Buffer.from(frame.data, "base64"));
    } else if (frame?.k === "err" && typeof frame.data === "string") {
      const chunk = Buffer.from(frame.data, "base64");
      stderrBytes += chunk.length;
      if (stderrBytes <= 65536) stderrChunks.push(chunk);
    } else if (frame?.k === "stdoutEnd") {
      stdout.end();
    } else if (frame?.k === "exit") {
      leaderExited = true;
    } else if (frame?.k === "ack") {
      const entry = pending.get(frame.id);
      if (!entry) return;
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      if (frame.ok === true) entry.resolve(frame);
      else entry.reject(fail("child_control_refused",
        frame.code ?? "ack_refused"));
    }
  };

  helper.stdout.setEncoding("utf8");
  helper.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      let frame;
      try { frame = JSON.parse(line); } catch { continue; }
      onFrame(frame);
    }
  });
  helper.stderr.on("data", (chunk) => {
    stderrBytes += chunk.length;
    if (stderrBytes <= 65536) stderrChunks.push(Buffer.from(chunk));
  });
  helper.on("exit", () => {
    helperExited = true;
    leaderExited = true;
    if (!receiptSettled) {
      receiptSettled = true;
      clearTimeout(receiptTimer);
      rejectReceipt(fail("child_adapter_unavailable",
        "helper_exited_before_receipt"));
    }
    settlePending(fail("child_control_unavailable", "helper_exited"));
    stdout.end();
  });
  helper.on("error", () => {
    helperExited = true;
    settlePending(fail("child_control_unavailable", "helper_error"));
  });
  helper.stdin.on("error", () => {});

  const control = (kind) => new Promise((resolve, reject) => {
    if (helperExited) {
      reject(fail("child_control_unavailable", "helper_exited"));
      return;
    }
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(fail("child_control_unavailable", `${kind}_timeout`));
    }, CONTROL_TIMEOUT_MS);
    pending.set(id, { resolve, reject, timer });
    if (!send({ k: kind, id })) {
      pending.delete(id);
      clearTimeout(timer);
      reject(fail("child_control_unavailable", "helper_stdin_closed"));
    }
  });

  const request = {
    op: "childSpawn",
    executable: spec.executable,
    args: [...spec.args],
    cwd: spec.cwd,
    env: { ...spec.env },
  };
  helper.stdin.write(`${JSON.stringify(request)}\n`);

  return receipt.then((created) => {
    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        send({ k: "in", data: Buffer.from(chunk).toString("base64") });
        callback();
      },
      final(callback) {
        send({ k: "stdinEnd" });
        callback();
      },
    });
    stdin.on("error", () => {});
    const child = {
      pid: created.pid,
      creationIdentity: created.creationIdentity,
      suspended: created.suspended === true,
      jobAssigned: created.jobAssigned === true,
      stdin,
      stdout,
      isAlive() { return !leaderExited && !helperExited; },
      get alive() { return !leaderExited && !helperExited; },
      stderrText() {
        return Buffer.concat(stderrChunks).toString("utf8");
      },
      async resume() {
        if (resumed) throw fail("child_control_refused", "already_resumed");
        await control("resume");
        resumed = true;
      },
      async terminateTree() {
        if (helperExited) return;
        try { await control("terminate"); }
        catch (err) {
          if (helperExited) return;
          throw err;
        }
      },
      async verifyExit() {
        if (helperExited) return false;
        let frame;
        try { frame = await control("verifyExit"); }
        catch { return false; }
        if (frame.exited === true) {
          // Tree proven gone: release the helper (EOF ends it).
          try { helper.stdin.end(); } catch { /* already closed */ }
          return true;
        }
        return false;
      },
    };
    if (!child.suspended || !child.jobAssigned ||
        !Number.isInteger(child.pid) || child.pid < 1 ||
        typeof child.creationIdentity !== "string" ||
        child.creationIdentity.length === 0) {
      const err = fail("child_not_suspended_in_job");
      err.child = child;
      throw err;
    }
    return child;
  }, (err) => {
    // No receipt: nothing was proven created. Closing helper
    // stdin terminates any tree it may have made; kill as well
    // so a wedged helper cannot linger.
    try { helper.stdin.end(); } catch { /* already closed */ }
    try { helper.kill(); } catch { /* already exited */ }
    throw err;
  });
}
