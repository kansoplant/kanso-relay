# ADR-0042 — Local Node Daemon composition root + disposition contract v1

Status: proposed for Codex review (Owner approved activation code
2026-12-29 per packet R1–R6; no merge/deploy/shadow/canary/cutover in
this slice). Note: parallel activation branches may also claim
0041; renumber at integration if needed.

## Context

ADR-0039 rehearsed journal + wrapper composition through test-only
adapters; ADR-0040 added the real Relay client and single-route
runner with an injected handler. Nothing connected the runner to the
real journal/sidecar in production code, and the disposition
semantics R2 requires (delivered/deferred/denied/proven-not-submitted/
failed-before-effect/admitted-without-submit/evidence-pending/
canonical-pending/in-doubt/ack-unknown) existed only implicitly
across the rehearsal adapters.

## Decision

- Freeze the disposition/recovery contract as versioned doc
  `apps/local-node-daemon/docs/disposition-contract-v1.md`: every
  state with request/response/auth/binding/idempotency, canonical
  state, lease/attempt effects and allowed next actions, plus
  current-permission deadline/fencing, outstanding/continuity,
  missing journal/anchor, ACK lookup and revoked-node operator path.
- Add the production composition root in
  `apps/local-node-daemon/src/composition/`: recovery before claim,
  readiness/Pool/quota/busy pre-check before claim (pre-claim defer
  burns no attempt), claim→binding mapping with deterministic
  per-attempt commandId, S1 admission/canonical adapters (lookup
  before same-command resume; retained byte-identical evidence),
  one journal permit authority behind the wrapper port, bounded
  lease renewal, durable ack intent with lookup-gated reconcile,
  and operator in-doubt reconcile. Concurrency is 1; no general
  lane/priority in this slice.
- ACK only after durable settled `delivered`. Non-delivered settled
  dispositions are canonical releases and are never ACKed.
- Where S1 cannot express a disposition (post-claim defer/release,
  canonical confirm for deferred/aborted/denied, outstanding
  enumeration + journal continuity, dedicated ACK-status lookup),
  the attempt holds `canonical_pending`/`evidence_pending` with a
  reason code. The daemon never synthesizes success.

## Consequences

- Happy path and fault matrix run against DTO-faithful mock Relay
  state with the real journal on disk; send count is 0 or 1 exactly.
- Post-claim busy/denied/aborted attempts block the lane until the
  server gaps (contract §9 G1/G2) close; canary must not start on
  the assumption they settle.
- Missing local journal/anchor is an operator incident until
  outstanding enumeration (G3) exists.
- Entrypoint/shadow loop, Codex seam linking and Windows durability
  remain their own workstreams; composition takes Pool/seam as
  injected ports and fails closed when they are absent.

## Alternatives considered

- Resume an admitted-without-submit grant into a submit after
  restart with fresh permission: rejected for v1; the sidecar has
  no resume-grant path and permit/journal ordering cannot be
  reconstructed honestly. Recovery reconciles proven-not-submitted.
- Map deferred/aborted to `refused_before_inject` evidence to make
  them settle: rejected; it corrupts retry semantics and hides the
  missing server contract.
- Blind ACK/admission retry on response loss: rejected; lookup or
  byte-identical idempotent replay only.
