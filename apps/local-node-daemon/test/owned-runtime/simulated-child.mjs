// Simulated owned child + app-server over real stdio streams:
// the production ProviderConnection speaks JSON-RPC to this
// fake server exactly as it would to the owned Codex child.
// Faithful to the app-server contract (ADR-0050): initialize
// must be followed by the initialized notification before any
// other request, thread/start reports effective model/cwd/
// approval/sandbox at top level (request sandbox is the
// kebab-case SandboxMode enum; the response SandboxPolicy
// type tag is camelCase), and MCP/hook facts come from
// mcpServerStatus/list + hooks/list + config/read.
// Simulated only: no process, account, home or credential.
import { PassThrough } from "node:stream";

export const SIM_POLICY = Object.freeze({
  sandbox: "readOnly", approval: "on-request",
  networkAccess: false, mcpServers: [], hookTrust: "trusted",
});
export const SIM_PROVIDER_VERSION_PIN = "1.2.3";

export function makeSimulatedChild({
  threadId = "thread-1",
  model = "model-a",
  cwd = "/local/workspace/project",
  policy = SIM_POLICY,
  userAgent = "codex-cli/1.2.3 (simulated)",
  configuredMcpServers = [],
  hooks = [],
  // Transcript fault injection for finding-2 tests.
  threadStartPatch = null,
  mcpStatusData = null,
  configHooksEnabled = null,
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
  let initializeSeen = false;
  let initializedSeen = false;
  let threadConfig = null;

  const write = (frame) => fromServer.write(`${JSON.stringify(frame)}\n`);
  const server = {
    frames, responses, loaded,
    get initializedSeen() { return initializedSeen; },
    emit(frame) { write(frame); },
    emitApproval({ id = "approval-1", turnId = "turn-1" } = {}) {
      write({
        jsonrpc: "2.0", id,
        method: "item/commandExecution/requestApproval",
        params: { threadId, turnId, command: "simulated" },
      });
    },
  };

  const configResult = () => ({
    config: {
      mcp_servers: Object.fromEntries(configuredMcpServers.map(
        (name) => [name, { enabled: true }])),
      features: {
        hooks: configHooksEnabled ??
          threadConfig?.["features.hooks"] ??
          (policy.hookTrust === "trusted" ||
            policy.hookTrust === "managed"),
      },
    },
    origins: {},
  });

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
      if (frame.method === "initialized") {
        if (initializeSeen) initializedSeen = true;
        continue;
      }
      if (frame.method !== "initialize" && !initializedSeen) {
        write({ jsonrpc: "2.0", id: frame.id, error: {
          code: -32000, message: "not_initialized",
        } });
        continue;
      }
      if (frame.method === "initialize") {
        initializeSeen = true;
        write({ jsonrpc: "2.0", id: frame.id,
          result: { userAgent } });
      } else if (frame.method === "thread/loaded/list") {
        write({ jsonrpc: "2.0", id: frame.id,
          result: { data: [...loaded] } });
      } else if (frame.method === "config/read") {
        write({ jsonrpc: "2.0", id: frame.id,
          result: configResult() });
      } else if (frame.method === "thread/start") {
        loaded.add(threadId);
        threadConfig = frame.params?.config ?? {};
        // Faithful wire: request carries kebab-case
        // SandboxMode, response type tag is camelCase. An
        // unrecognised request value is echoed verbatim so
        // mismatch tests still observe it.
        const wireToType = {
          "read-only": "readOnly",
          "workspace-write": "workspaceWrite",
          "danger-full-access": "dangerFullAccess",
        };
        const sandbox = wireToType[frame.params?.sandbox] ??
          frame.params?.sandbox ?? policy.sandbox;
        const result = {
          thread: { id: threadId },
          model: frame.params?.model ?? model,
          cwd: frame.params?.cwd ?? cwd,
          approvalPolicy: frame.params?.approvalPolicy,
          sandbox: {
            type: sandbox,
            ...(sandbox === "workspaceWrite" ? {
              networkAccess:
                threadConfig["sandbox_workspace_write.network_access"],
            } : {}),
          },
        };
        write({ jsonrpc: "2.0", id: frame.id,
          result: { ...result, ...(threadStartPatch ?? {}) } });
      } else if (frame.method === "mcpServerStatus/list") {
        const data = mcpStatusData ?? configuredMcpServers.map(
          (name) => ({
            name,
            runtimeStatus:
              threadConfig?.[`mcp_servers.${name}.enabled`] === false
                ? "disabled" : "connected",
            tools: {}, authStatus: "notLoggedIn",
          }));
        write({ jsonrpc: "2.0", id: frame.id,
          result: { data, nextCursor: null } });
      } else if (frame.method === "hooks/list") {
        write({ jsonrpc: "2.0", id: frame.id, result: {
          data: (frame.params?.cwds ?? [cwd]).map((entryCwd) => ({
            cwd: entryCwd, hooks, warnings: [], errors: [],
          })),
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
