# ADR-0040 — Local Node Daemon real-Relay connection, narrow single route

Status: proposed for Codex review (Owner approved narrow scope
2026-12-29: one agent, one route; no merge/deploy/wide active route).

## Context

ADR-0039 rehearsal composed journal + wrapper + FakeS1/FakePool and
passed bounded re-review. The next step is connecting the daemon to the
real Relay HTTP surface without disturbing the live hook: claiming a
real agent's queue would steal work, and S1 admission endpoints are
not on the trial deployment yet (trial main predates S1).

## Decision

- `apps/local-node-daemon/src/relay/` adds a real HTTP client
  (health, queue list/claim/renew/ack with the agent token;
  admission lookup/request and evidence with the node token), a
  strict config, and a one-message runner.
- Config is disabled by default, names exactly one recipient agent,
  requires HTTPS (HTTP only for localhost), references secrets by
  environment-variable name only, and fails closed before any network
  call when an enabled mode lacks its token.
- `shadow` mode only reads health + pending count and never claims,
  so it can run against the real Relay beside the live hook.
- `single_route` mode claims at most one entry (`limit: 1`, with
  `registrationId` when configured), verifies recipient binding,
  hands the entry to the injected journal/wrapper handler, and ACKs
  only after a durable `settled` disposition.
- No POST is ever auto-retried: a lost response is
  `relay_outcome_unknown` / `ack_unknown` and holds for
  reconciliation (admission lookup, retained identical evidence
  replay per I-03), never a blind resend.

## Consequences

- Nothing runs against the real Relay until an operator explicitly
  enables a config; this slice ships no entrypoint that enables
  itself, no merge, no deploy, no wide active route.
- Live single-route use still needs S1 deployed (admission/evidence),
  a provisioned node credential + registration for the one agent,
  Windows/native qualification, and a separate Owner gate.

## Alternatives considered

- Claim in shadow mode and requeue: rejected, it races the live hook
  and can delay or duplicate handling.
- Retry POSTs with backoff: rejected, ambiguous outcomes must
  reconcile, not resend (at-least-once + idempotent, never
  exactly-once).

## Amendment 2026-12-29 — Codex findings RR-01…RR-04

- RR-01: the runner validates the real `AckResponse`
  (`batchId`, `acked[]`, `missing[]`) before reporting `acked`;
  entry in `missing` reports `ack_missing`, any other malformed or
  foreign-batch result reports `ack_unknown`. HTTP 200 alone is
  never treated as proof of ACK.
- RR-02: the full `ClaimResponse` binding is validated against the
  real DTOs before the handler runs — batch/lease shape, mandatory
  recipient + `claimedBy` binding, claimed status, live lease, and
  the message matched by `queueEntryId` + message id (never by
  position). Malformed claims hold; they never read as idle.
- RR-03: the client sends `redirect: "error"` on every call, so a
  307/308 cannot silently re-send a state-changing POST.
- RR-04: the settlement contract is the Sidecar `AttemptRunResult`
  shape — only `{status:"settled", disposition:<confirmable>}` is
  ACKable; `canonical_pending`/`in_doubt`/`hold_unknown` and the
  legacy `{disposition:"settled"}` shape hold without ACK.

## Amendment 2026-12-29 — Codex findings RR-02-R1/R2

- RR-02-R1: when `registrationId` is configured (S1 path), the
  claimed entry must carry a well-formed `ClaimAttemptInfo`
  (`attemptId`, `attemptNo >= 1`, `capabilityVersion === 1`,
  `routeMode === "admission_required"`, `routeEpoch >= 1`,
  `sessionGeneration >= 1`, bare-hex SHA-256 `payloadDigest`) bound
  to exactly that registration and to the claim batch as `leaseId`.
  Missing/null/foreign/wrong-lease/malformed attempts hold before
  the handler with 0 ACK; no legacy downgrade.
- RR-02-R2: a successful POST whose body cannot be consumed or
  parsed (truncation after headers, body timeout/abort, invalid
  JSON, non-object) is `relay_outcome_unknown`, never
  `relay_response_malformed` and never idle: the write may already
  have committed, so the runner holds and reconciliation must
  precede any follow-up claim. GET malformed stays distinct;
  definite HTTP errors keep their status/code.

## Amendment 2026-12-29 — payloadDigest type guard

- `deliveryAttempt.payloadDigest` must be a string before the
  bare-hex SHA-256 pattern is applied. Arrays, numbers, null and
  other non-string JSON values hold as `claim_attempt_invalid`
  before the handler, with 0 ACK; regex coercion is never accepted
  as a digest.
