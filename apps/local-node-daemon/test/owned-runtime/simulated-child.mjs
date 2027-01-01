// Simulated owned child + app-server over real stdio streams:
// the production ProviderConnection speaks JSON-RPC to this
// fake server exactly as it would to the owned Codex child.
// Simulated only: no process, account, home or credential.
import { PassThrough } from "node:stream";

export const SIM_POLICY = Object.freeze({
  sandbox: "readOnly", approval: "on-request",
  networkAccess: false, mcpServers: [], hookTrust: "trusted",
});

export function makeSimulatedChild({
  threadId = "thread-1",
  model = "model-a",
  cwd = "/local/workspace/project",
  policy = SIM_POLICY,
  // Script hooks: onTurnStart(frame, server) may return
  // "refuse" (JSON-RPC error), "ambiguous" (drop connection),
  // or emit approvals before the response via server.emit().
  onTurnStart = null,
  turnStatus = "completed",
} = {}) {
  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const loaded = new Set();
  const frames = [];
  const responses = [];
  let buffer = "";
  let turnCounter = 0;

  const write = (frame) => fromServer.write(`${JSON.stringify(frame)}\n`);
  const server = {
    frames, responses, loaded,
    emit(frame) { write(frame); },
    emitApproval({ id = "approval-1", turnId = "turn-1" } = {}) {
      write({
        jsonrpc: "2.0", id,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId, command: "simulated" },
      });
    },
  };

  toServer.setEncoding("utf8");
  toServer.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const frame = JSON.parse(line);
      frames.push(frame);
      if (!frame.method) { responses.push(frame); continue; }
      if (frame.method === "initialize") {
        write({ jsonrpc: "2.0", id: frame.id,
          result: { userAgent: "simulated-app-server" } });
      } else if (frame.method === "thread/loaded/list") {
        write({ jsonrpc: "2.0", id: frame.id,
          result: { data: [...loaded] } });
      } else if (frame.method === "thread/start") {
        loaded.add(threadId);
        write({ jsonrpc: "2.0", id: frame.id, result: {
          thread: { id: threadId, model, cwd, policy },
        } });
      } else if (frame.method === "turn/start") {
        turnCounter += 1;
        const turnId = `turn-${turnCounter}`;
        const scripted = onTurnStart?.(frame, server, turnId);
        if (scripted === "refuse") {
          write({ jsonrpc: "2.0", id: frame.id, error: {
            code: -32000, message: "turn_refused_simulated",
          } });
          continue;
        }
        if (scripted === "ambiguous") {
          fromServer.end();
          continue;
        }
        write({ jsonrpc: "2.0", id: frame.id,
          result: { turn: { id: turnId, status: "inProgress" } } });
        write({ jsonrpc: "2.0", method: "turn/completed",
          params: { threadId,
            turn: { id: turnId, status: turnStatus } } });
      } else {
        write({ jsonrpc: "2.0", id: frame.id, result: {} });
      }
    }
  });

  const calls = [];
  const child = {
    pid: 4242,
    creationIdentity: "sim-created-1",
    suspended: true,
    jobAssigned: true,
    stdin: toServer,
    stdout: fromServer,
    calls,
    async resume() { calls.push("resume"); },
    async terminateTree() { calls.push("terminateTree"); },
    async verifyExit() { calls.push("verifyExit"); return true; },
  };
  const childAdapter = {
    async createSuspended(spec) {
      calls.push(["createSuspended", spec]);
      return child;
    },
  };
  return { child, childAdapter, server };
}
