# ADR-0038 — Codex B wrapper starts as a port interface with mocks

Status: Accepted for the interface slice (Owner approval
2026-12-29). Not a merge, deploy or active-rollout approval.

## Context

The Local Node Daemon plan v0.3 and reuse gate G1/G2 chose B+C
conditionally: link the pinned `AgentWorkforce/relay` library
(`6c500d5f3b5f1407c476ad84a647087d1840c73a`,
`default-features=false`) for a narrow Codex native seam, while
KANSO keeps queue, auth, audit, admission, Pool leases, journal and
settlement. The Codex B wrapper spec (2026-12-29) fixes the seam
allowlist/denylist, exact thread/home binding, clean env, busy-wait
without steer, approval/sandbox preservation, exact receipt
correlation, outcome mapping and the qualification matrix. Narrow
qualification proved one nonce roundtrip only; busy-wait under load,
approval routing, crash/disconnect and footprint remain unproven.

## Decision

Implement the wrapper first as a dependency-free port interface in
`apps/local-node-daemon/src/codex-b/`, with in-memory mocks and unit
tests, before any upstream code is linked or run:

- Port: `seam` only (loaded threads, read thread, verify process,
  rollout state, `sendIfLoaded`, observe receipt). A seam exposing a
  denied capability (serve/Core/Relaycast/plugins/telemetry/steer/
  queue/…) is rejected by `assertSeamSurface`. Claim, admission,
  journal, settlement and ACK are the sidecar's lifecycle, not the
  wrapper's (see Amendment).
- Pure modules own binding validation, clean-env construction,
  outcome mapping and receipt/evidence rules, each under the ES-21
  ceiling and split by responsibility (ES-22).

## Consequences

- The KANSO-side contract is reviewable and testable now, and the
  fallback to option C (extracting the seam) keeps the same interface,
  outcome mapping and evidence binding, per spec §11.
- No upstream footprint, license inventory or runtime behaviour is
  introduced or claimed; those gates still block linking the library.
- The mock seam is a test double only. It must not be wired to a real
  recipient, home or thread, and passing these unit tests is not
  qualification evidence for the matrix in spec §10.

## Alternatives considered

- Link the pinned library immediately: rejected — footprint/license
  and the §12 open points are not yet accepted, and a build would
  claim more than the narrow qualification proved.
- Extract the seam now (pure C): deferred — B is tried first under
  the conditional B+C decision; C remains the fallback if B fails a
  safety, footprint or license gate.
- Run the upstream binary/`serve`: rejected — it would create a
  second messaging owner beside KANSO (spec §1.1).

## Amendment — observation seam, event integrity, submit guard

Review of the first interface draft (2026-12-29, findings W1/W2/X1)
found the wrapper had grown the old lifecycle instead of the
approved observation seam, that the rollout/receipt interface did
not prove exact event integrity, and that concurrent submits of the
same command could double-submit. The interface is amended, still
interface/mocks/tests only:

- **Observation-only (W1):** the wrapper exposes `verify`, `submit`
  and `observe`, each returning an observation for the sidecar. It
  takes no `journal`/`admission` port (the constructor refuses
  lifecycle ports) and never claims, admits, settles or ACKs.
  Outcome → KANSO state mapping remains a pure helper for the
  sidecar. Model/policy preflight, busy defer (`waiting`, attempt
  not burned) and ambiguous-submit `in_doubt` are unchanged.
- **Exact event integrity (W2):** a delivery carries a correlation
  marker and a payload digest that must equal the sha256 of the
  exact payload. The rollout snapshot must carry exact rollout
  identity, tail offset, sequence and tail hash for the thread/home.
  A receipt observes `delivered` only when its binding (command,
  correlation, digest, thread, home, rollout) matches exactly and
  its hash chain links event-by-event, with contiguous offsets and
  sequences, from the pre-submit tail to the receipt event.
  Unreadable rollout/receipt or any missing/malformed integrity
  field fails closed (`refused` before submit, `in_doubt` after a
  possible submit).
- **No double submit (X1):** the same-command guard is registered
  synchronously before any await; concurrent/repeated same-binding
  submits join or return the original observation, the same command
  id under a different binding is refused, and submits to one
  thread are serialized. Proven-not-submitted outcomes release the
  guard; `submitted`/`in_doubt` retain it.

This amendment claims no real-rollout capability: whether a real
Codex rollout can supply the correlation marker and hash chain is a
qualification-matrix question, unchanged from the Decision above.

## Amendment 2 — one-shot permit, shared authority, positive completeness

Review of the amended interface (2026-12-29, findings W-A1/W-A2/
W-A3) found submit still needed no sidecar permit, did not pass
`Hide::Never`, and re-armed its guard after a transient error; the
guard was per-wrapper-instance and queued input stayed mutable;
and a receipt needed no positive complete-event proof while
unknown process-env provenance still passed. Still interface/
mocks/tests only:

- **Mandatory one-shot permit (W-A1):** submit requires a sidecar
  permit bound exactly to recipient/generation/thread/home,
  message/attempt/command/correlation/evidence, payload digest,
  model, policy and Pool lease identity. Absent, unknown,
  wrong-binding or consumed permits refuse without reaching the
  seam. Busy/verify is separate from consumption (`verify` takes
  no permit; `waiting`/`refused` leaves the permit issued); a
  submit that passes fresh verify consumes its permit atomically
  in the authority immediately before the one `sendIfLoaded`,
  always with `Hide::Never`. A consumed permit never re-arms,
  including after a transient proven-not-submitted outcome: only
  the sidecar may issue a replacement, and only after
  proven-not-submitted. After ambiguity or a crash between consume
  and outcome (`consumed_unknown`), no replacement permit may be
  issued for the same attempt or command. Observations only: the
  wrapper still claims/admits/settles/ACKs nothing, and issuance
  is not a wrapper port.
- **Shared authority, frozen input (W-A2):** the lane, permit
  store and same-command guard move out of the wrapper into the
  injected sidecar permit authority, shared across instances; a
  wrapper without it cannot be constructed, and a replacement
  wrapper on the same authority (recovery) cannot resubmit a
  consumed permit or a retained submitted/in_doubt command.
  Caller input is snapshotted and frozen synchronously before
  queueing and never re-read, so mutation while queued cannot
  change what is verified, permitted or sent. The in-memory
  authority is the reference/test double for the port; the real
  sidecar authority must persist consumption before the send and
  treat a recovered `consumed_unknown` permit as locked.
- **Positive completeness and provenance (W-A3):** a receipt
  observes `delivered` only with positive complete-event proof —
  snapshot tail, every chain entry and the receipt event itself
  affirm `eventComplete: true`; incomplete/torn is `in_doubt`
  (`receipt_incomplete`), never delivered. That is complete-event
  integrity, not turn completion. Joining an existing process
  requires positive env provenance (`envProvenance: "verified"`
  with a readable exact-home env and no credential override);
  unknown, error or missing provenance refuses.

## Amendment — direct upstream linkage (ADR-0047)

The seam allowlist in this ADR is now linked directly: the Rust
helper depends on the pinned `agent-relay-node` crate
(`default-features=false`) and names only the allowlisted symbols
(corrected prefix `agent_relay_node::relay::…`, plus
`relay::peer::current_uid`), superseding ADR-0045's
reimplementation. The wrapper contract here is unchanged —
observation-only, permit-bound single `send_if_loaded` with
`Hide::Never`, exact receipt correlation — with three facade
additions recorded in ADR-0047: the final-gate `validUntilMs`
deadline rides into the helper request (`permit_expired` before
proxying), receipt observation requires the upstream turn id for
the correlation in agreement with the trailer/hash chain, and
helper qualification is an observed `describe` handshake after a
digest match, never a config assertion. `read_one` exposes no
model/policy, so that preflight check blocks honestly until
upstream exposes them.
