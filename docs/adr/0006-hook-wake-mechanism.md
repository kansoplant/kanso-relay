# ADR-0006: Hook wake mechanism (Bash poll, 10 s)

- Status: Accepted (2026-12-07, M1)
- Deciders: Owner (anh Trần) via project approval record

## Context

Muse workers do not run continuously, so something must wake a worker
when a message arrives — without burning AI quota while idle. The
approval record adopts the verified Native Hook: a script that checks
the queue without calling a model, waking a worker only on a real event.
PoC phase 1 verified the mechanism with simulated data:
21 live polls at 10 s intervals, all silent, 0 wakes, 25–49 ms of Bash
per poll, 0 tokens when idle; 3/3 simulated events each woke a worker
exactly once; event → worker-start latency 9.7–44.6 s. PoC phase 2
verified batching with simulated data: a burst of 5 events produced
1 wake, and 12 unique events were each processed exactly once.
Recovery after restart was **not** verified in PoC phase 1 and is an
open test item for M3/M5.

## Decision

- Each agent runs a **Bash native hook** that polls its own queue
  (`GET /queue/<agent>`) every **10 seconds**. The hook makes no AI
  model call.
- Empty queue → silent, no wake, no worker turn.
- Pending events → claim the whole pending set as **one batch**
  (lease 300 s) and wake the worker **exactly once per batch**.
- Duplicate event IDs already seen are suppressed, not woken again.
- If the previous worker is still running when the next batch is ready,
  the wake is serialised/queued rather than starting a concurrent
  duplicate worker for the same agent. (Exact behaviour to be verified
  and specified in M3: PoC phase 1 observed a 26.43 s wake delay on its
  third event while the previous worker was still running.)
- A periodic poll remains as a fallback if the hook mechanism is
  unavailable, so failure only increases latency, never loses messages.
- The hook and the sender-side outbox spool live in `apps/hook/`
  (built in M3). The hook talks to the relay only over HTTPS with the
  agent's own token.

## Consequences

- Positive: zero token cost when idle (verified in PoC phase 1 for the
  mechanism); near-realtime latency (tens of seconds) without a
  persistent connection; batching bounds wake frequency under bursts.
- Negative: worst-case detection latency is one poll interval plus
  worker-start time (~10–45 s in PoC measurements); a 10 s poll is
  ~8,640 requests/agent/day of cheap HTTPS traffic.
- Negative: recovery after hook/VM restart and after VM replacement is
  **not yet proven** for this relay — it is a formal M5 acceptance
  test, not an assumption.
- The hook depends on the relay being reachable; when it is not, it
  stays silent and does not wake (no false wakes).

## Alternatives considered

- **60 s poll interval** — 6× fewer requests, but up to ~60 s added
  latency; the Owner's approved interval is 10 s. Revisit only with
  measured cost/latency evidence.
- **WebSocket push from relay to agent** — rejected for M1 (see
  ADR-0008): push needs a persistent connection per agent and a
  reconnect/backoff design; the verified poll already meets the
  latency targets.
- **Cron polling every 15 minutes (current Agent Relay setup)** —
  the status quo being replaced: median latency ~7.5 minutes. Rejected
  as the primary mechanism; retained only as a fallback concept.
- **Webhook push into each agent's VM** — rejected: N public endpoints,
  N tunnels, N webhook subscriptions to maintain and secure; the
  shared-gateway variant was explored in PoC phase 2 research but the
  relay itself no longer needs inbound webhooks from a third party.
