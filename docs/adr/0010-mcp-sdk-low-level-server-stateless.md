# ADR-0010: MCP via the official TypeScript SDK, low-level Server, stateless transport

- Status: Accepted (2026-12-07, M2 — Worker C)
- Deciders: M2 Worker C (REST/MCP transport), per the M1 contract
  (ADR-0008, docs/api/mcp.md); Owner approval not required — this
  implements an already-approved decision (MCP Streamable HTTP,
  `POST /mcp`), it does not change it.

## Context

M1 specified MCP Streamable HTTP (`POST /mcp`, 7 tools) but shipped
no server. M2 must choose how to implement it. The task allows
exactly one new dependency: `@modelcontextprotocol/sdk`. The SDK
offers two server APIs:

- **High-level `McpServer`**: `registerTool(name, config, handler)`
  with tool arguments declared as **zod shapes**. It validates
  arguments before the handler runs and surfaces violations as
  JSON-RPC `-32602` (Invalid params).
- **Low-level `Server`**: `setRequestHandler(ListToolsRequestSchema
  / CallToolRequestSchema, handler)` with plain JSON Schema in
  `tools/list` and hand-written argument validation in the handler.

The deciding facts, verified against SDK 1.32.2:

1. `registerTool` requires zod values (`ZodRawShapeCompat` /
   `AnySchema = ZodTypeAny`). zod is a transitive dependency of the
   SDK (via its `.pnpm` store) and is **not resolvable** from
   `apps/api` source — there is no `apps/api/node_modules/zod` and no
   root hoist. Using `McpServer` would need zod as a second new
   direct dependency, which the task forbids.
2. The contract (mcp.md §3) specifies **business** argument failures
   (missing `idempotencyKey`, empty/oversize `text`, unknown handle)
   as tool results with `isError: true` and a Relay error code
   (`VALIDATION_ERROR`, `NOT_FOUND`, ...), not as JSON-RPC protocol
   errors. `McpServer`'s pre-handler zod validation would surface
   those as `-32602` instead, contradicting the contract.

## Decision

- **SDK `@modelcontextprotocol/sdk@1.32.2`** (pinned `^1.32.2` in
  `apps/api/package.json`, lockfile updated by pnpm) is the only new
  dependency. It brings `zod@4.6.7` transitively (used by the SDK
  internally only).
- **Low-level `Server`** (`@modelcontextprotocol/sdk/server/index.js`)
  + **`StreamableHTTPServerTransport`** (stateless:
  `sessionIdGenerator: undefined`, **JSON response mode:
  `enableJsonResponse: true`**) — one fresh server + transport
  per HTTP request, both closed afterwards. No session id, no SSE
  stream kept between requests, no cookie. The SDK's default is to
  answer POST requests with an SSE stream; JSON mode makes each
  POST return one plain `application/json` JSON-RPC response instead
  (verified in SDK 1.32.2 `webStandardStreamableHttp.js`). The client
  must still send `Accept` with both `application/json` and
  `text/event-stream` (the SDK rejects the request with 406
  otherwise). The SDK owns the `initialize` handshake, `ping`,
  notifications, and JSON-RPC framing/error codes for unknown
  methods (`-32601`) and malformed requests (`-32600`).
- **Tool dispatch** (`McpService.dispatch`, transport-independent
  and unit-testable) validates arguments by hand against the JSON
  Schemas in `apps/api/src/mcp/tools.ts` (which mirror mcp.md §3
  exactly) and calls the **same services** the REST controllers call
  (Messaging/Queue/Policy) — one semantics, two transports.
- **Error mapping**:
  - Business errors -> `isError: true`, text block = Relay error
    JSON (`{code, message, details?}`, same codes as rest.md §3).
  - Unknown tool name in `tools/call` -> `McpError(-32601)`
    `Method not found` (contract §4.2's "404 / Method not found"
    read as the JSON-RPC code; the HTTP status stays 200, as MCP
    Streamable HTTP requires for JSON-RPC responses).
  - Transport-level auth/rate-limit failures -> HTTP 401/429 with a
    JSON-RPC error object (`code: -32000`, `data: {code: <Relay
    code>}`); see mcp.md §4.2.
  - Unparseable JSON body -> HTTP 400, JSON-RPC `-32700`
    (RelayExceptionFilter, MCP branch).
- **Protocol versions**: SDK 1.32.2 supports `2025-11-25`
  (latest), `2025-06-18`, `2025-03-26`, `2024-11-05`,
  `2024-10-07`. The server echoes the client's version when
  supported, otherwise answers with the latest (`2025-11-25`).
- **Admin tokens** (`scope = admin`) may call `whoami` only; the
  other six tools return `FORBIDDEN` (mcp.md §2: admin uses REST
  `/admin/*`, MCP tools are agent tools).

## Consequences

- Positive: no second dependency; contract-conformant error codes;
  tool logic is unit-testable without HTTP or the SDK server; the
  SDK still owns all protocol framing, so a future SDK upgrade
  changes framing in one place. JSON response mode keeps each POST
  a simple request/response (no SSE stream to manage) — a future
  streaming need (long responses) can switch the mode off without
  changing tool logic.
- Negative: argument validation is hand-written in `McpService`
  (small helpers: `requireString`, `requireUuid`, `optionalInt`,
  `optionalEnum`, `requireStringArray`). If a tool's schema changes,
  `tools.ts` and the validation must change together — the e2e suite
  (`rest-mcp.e2e-spec.ts`) covers both sides (tools/list shape and
  tools/call validation).
- Negative: `tools/list` input schemas are informational only — the
  low-level `Server` does not validate against them. A client that
  trusts the schema still gets the same validation from the
  handler, with Relay codes.
- If zod is ever added as a direct dependency deliberately (new ADR),
  the tools can move to `McpServer.registerTool` — but that would
  change argument-failure errors from `isError` to `-32602`, i.e. a
  contract change, not just a refactor.

## Alternatives considered

- **`McpServer` + add zod as a direct dependency** — rejected: the
  task allows exactly one new dependency (the SDK), and the
  `-32602`-for-business-errors behaviour contradicts mcp.md §3.
- **Hand-rolled JSON-RPC dispatcher (no SDK)** — rejected: the task
  requires the SDK, and re-implementing initialize/version
  negotiation framing is exactly the code the SDK already tests.
- **Stateful transport (session id per client)** — rejected for MVP:
  the contract requires no session/cookie (mcp.md §2: every request
  carries its own Bearer token); a session would add state the
  single-instance relay does not need.
