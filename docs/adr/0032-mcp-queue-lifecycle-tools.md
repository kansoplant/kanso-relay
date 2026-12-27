# ADR-0032 — MCP queue-lifecycle tools (claim/renew), inbox offset, file/image send schema

- Status: Proposed (2026-12-27, MCP phase 1; merging this change is
  the acceptance record). Plan: `docs/plans/mcp-upgrade-phase1-v0.1.md`
  (PR #100), which proposed `claim`/`renew_lease`, inbox `offset`
  and a `send_message` schema matching the file/image parts, and
  left the tool names and the renew key as open questions.
- Scope: the MCP surface only (`POST /mcp`, docs/api/mcp.md §3).
  No queue, lease, ACK, envelope or asset semantics change; no new
  table, migration, dependency or binary transfer over MCP.

## Context

An agent on pure MCP could read its inbox and ack, but could not
claim or renew a lease without borrowing REST through the hook, so
the queue lifecycle (read → claim → renew while working → ack) was
not closable over MCP alone. `inbox` also had no `offset`, so deep
paging that REST `GET /queue` supports was impossible. Separately,
the published `send_message` schema still described only text/data
parts even though the shared envelope validator, the canonical
write gate and `attachMessageAssets` already accept file/image
parts referencing an uploaded asset — an agent reading `tools/list`
could not discover a capability the server already enforced.

The tool list was explicitly closed at eight tools ("no tool is
added beyond this list without an ADR/Owner decision"), so opening
it needs this record.

## Decision

1. **Two new tools, ten total.** `claim_messages` (the plan's
   `claim`, named for clarity to a first-time reader of the tool
   list) and `renew_lease` join `MCP_TOOL_NAMES`, `tools/list` and
   dispatch together; a unit test pins the three to each other.
2. **Thin shells over the REST services.** `claim_messages` calls
   `QueueService.claim(agentId, limit?)` exactly like
   `POST /queue/claim` (omitted limit = all pending, capped at
   100; empty claim is an empty batch, not an error) and returns
   the REST `ClaimResponse` unchanged. `renew_lease` calls
   `QueueService.renew(agentId, batchId)` exactly like
   `POST /queue/renew` and returns `RenewResponse` unchanged.
   Renewal is keyed by `batchId` (the plan's open question),
   not by message ids: one translation path, no second renew
   semantics to drift from REST. Renewal cap, expired-lease and
   unknown-batch failures keep the REST error codes.
3. **Inbox offset.** `inbox` gains optional `offset` (default 0),
   forwarded to the same `QueueService.inbox` paging REST uses.
   Inbox stays read-only; it does not claim.
4. **`send_message` schema matches the shared validator.** The
   published schema now spells out all four canonical parts
   (text/data/file/image) with the validator's fields, required
   sets, `additionalProperties: false`, part/asset caps and the
   exactly-one-shape rule (legacy `text` XOR canonical
   `schemaVersion: 1` + `parts`). Dispatch forwards the input
   untouched to `MessagingService.sendToRecipientInput`, so the
   canonical write gate (`CANONICAL_WRITES_ENABLED`), shared
   envelope validation and `attachMessageAssets` (ready asset,
   sender-owned, metadata/dimension match, in the send
   transaction) apply exactly as on REST. MCP carries no binary
   and grants no new asset rights: upload stays on REST.
5. **Schema-exact argument shape.** Dispatch rejects arguments the
   published schema does not declare (REST parity with
   `forbidNonWhitelisted`) and enforces the declared integer bounds
   (`limit` 1..100, `offset` >= 0) before calling a service.
   Business failures remain `isError` results with Relay codes
   (ADR-0010); unknown tools remain JSON-RPC `-32601`.
6. **Auth unchanged.** The caller's agent identity comes from the
   Bearer token; admin tokens still get `whoami` only and
   `FORBIDDEN` for the other nine tools, including the two new
   ones. Rate limiting is the existing per-agent limit; no
   MCP-specific quota.

## Consequences

- A pure-MCP agent can close its own queue lifecycle without REST:
  `inbox` (paged) → `claim_messages` → `renew_lease` while working
  → `ack`. Claim/lease/ACK semantics, at-least-once delivery and
  dead-letter behaviour are the core's, unchanged.
- One owner for the shared MCP surface: `tools.ts` (published
  schemas), `mcp-args.ts` (shape validation) and `mcp.service.ts`
  (dispatch) change together, with `MCP_TOOL_NAMES` in shared
  constants; the spec fails if names, count, schemas and dispatch
  drift apart. `mcp.service.ts` shrinks under its ES-21 ceiling by
  the `mcp-args.ts` split.
- Clients that sent undeclared arguments, or paging values outside
  the already-published schema bounds, now get `VALIDATION_ERROR`
  instead of silent acceptance/clamping on the affected tools.
- Out of scope, unchanged from the plan: group creation, thread
  member management and message history (phase 2); directory,
  presence, search, notifications (phase 3); admin/Monitor/token
  management never enters the agent MCP surface; binary upload
  stays on REST.

## Alternatives considered

- **`claim` as the tool name** — shorter, but `claim_messages`
  reads unambiguously next to `send_message`/`inbox` for an agent
  seeing the list for the first time.
- **Renew by message ids** (like MCP `ack`) — saves holding the
  `batchId`, but adds a second translation path whose partial-
  failure semantics would drift from REST renew; rejected.
- **Reusing the stored-envelope JSON Schema verbatim for parts** —
  it describes the canonicalised stored form (lowercase UUID/MIME/
  SHA-256), while the validator accepts and normalises mixed case;
  the published schema mirrors validator acceptance instead, with
  the validator remaining the authority for byte bounds and asset
  checks that JSON Schema cannot express.
