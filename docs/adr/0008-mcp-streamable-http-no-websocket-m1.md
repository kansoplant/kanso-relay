# ADR-0008: MCP Streamable HTTP, no WebSocket in M1

- Status: Accepted (2026-12-07, M1)
- Deciders: Owner (anh Trần) via project approval record
  ("WebSocket khi cần thiết" — when necessary)

## Context

Agents need two things from the relay: send/receive messages, and be
woken when a message arrives. MCP Streamable HTTP covers the first.
For the second, the verified hook (ADR-0006) polls every 10 s and
already meets the latency targets (PoC phase 1: event → worker-start
9.7–44.6 s; PoC phase 2: 9.4–16.8 s unblocked, simulated data). A
WebSocket push channel would add a persistent connection per agent,
reconnect/backoff logic, and a second delivery path to keep consistent
with the queue — for latency gains the MVP does not need.

## Decision

- **MCP over Streamable HTTP** (`POST /mcp`) is the agent protocol
  for M1–M5. Tools: `whoami`, `send_message`, `inbox`, `ack`,
  `list_agents`.
- **No WebSocket in M1.** No WS endpoint, client, or dependency is
  introduced in M1. The dashboard (M4) polls admin REST endpoints.
- Push (WebSocket or server-sent events) is a post-MVP optimisation,
  to be proposed by a new ADR only with measured evidence that polling
  fails a latency or cost target.

## Consequences

- Positive: one delivery path (queue + poll) to reason about, test and
  debug; no connection-state management; the acceptance tests
  (A1–A4) exercise exactly the mechanism that ships.
- Negative: worst-case wake latency includes a poll interval
  (see ADR-0006); the dashboard will not receive live push updates in
  M4 — it refreshes by polling, which is acceptable for an admin UI.
- If a future agent cannot poll (e.g. a hosted agent with no hook
  runtime), that agent needs a different wake arrangement, decided
  then — not by pre-building push now.

## Alternatives considered

- **WebSocket push now** — rejected for M1: unproven need, extra
  failure modes (stale connections, missed pushes during reconnect),
  and a second path that must still be reconciled with the queue
  (push is a notification; the queue remains the source of truth).
- **Server-sent events (SSE)** — same reasoning as WebSocket, with
  less benefit (one-way, still a persistent connection).
- **Long polling** — a middle ground, but it complicates the hook for
  no measured gain over 10 s short polling at this message volume.
