# ADR-0045 — Native helper as public-protocol reimplementation (no upstream crate, no Relaycast)

Status: proposed for Codex review (PR #126 rework after CHANGES
REQUESTED 2026-12-31; Owner approved the extraction direction
2026-12-31. No merge, deploy, qualification or live session in this
slice).

## Context

The frozen seam (ADR-0038) pinned `AgentWorkforce/relay` at
`6c500d5f3b5f1407c476ad84a647087d1840c73a` with
`default-features=false`, expecting a native artifact linking only
the allowlisted seam (an Apache-2.0 behaviour reference). Step A
proved the pinned crate still pulls Relaycast (the upstream
message server) into the build graph. Codex review confirmed
Relaycast at revision `a7433eb2` is Apache-2.0, not BUSL-1.1, so
excluding it is not a licence decision: it is an
architectural/provenance decision. Relaycast must not enter
KANSO's core: KANSO Relay owns queue, admission, claim, journal
and ACK. Linking the crate is therefore not an option under that
boundary, and the first helper draft additionally failed
review on evidence grounds: synthesized receipt metadata, a fresh
app-server instead of the existing session, fabricated environment
provenance, syntactic-only qualification, successful-looking
incomplete Windows inspection, and rollout state that could report
idle mid-turn.

## Decision

- Two artifacts, one boundary: the JS daemon (claim/admission/
  journal/ACK, permit, binding) and `kanso-native-helper`, a
  zero-dependency Rust binary that only observes and, for
  `sendIfLoaded`, submits into an already-loaded thread. The
  helper is a reimplementation of the allowlisted seam behaviour
  over public interfaces (Codex app-server protocol, rollout JSONL,
  Win32). No upstream crate is depended on, linked or attested;
  the pin remains a behaviour reference and `SEAM_ALLOWLIST` the
  behaviour allowlist. `describe()` reports `nativeLinked: false`.
- Existing session only: the helper joins the already-running
  app-server via `codex app-server proxy` (upstream
  `SystemRunner::proxy_in_home` semantics), never
  `app-server --listen stdio://`. The child environment is
  scrubbed (allowlist inheritance, credential overrides removed,
  both `CODEX_HOME` and `CODEX_SQLITE_HOME` pinned to the exact
  home); the wrapper's cleaned env/cwd are validated, not ignored.
- Observed evidence only: receipt is the exact suffix after the
  pinned snapshot, hash-chained event by event from observed raw
  bytes, matching the exact binding trailer; process facts are
  structured observations compared to a registered expected
  process; environment provenance is `unknown` until actually
  observed for that process, and preflight refuses on unknown.
  Rollout idle requires an authoritative terminal event.
- Qualification is enforced, not asserted: the exact helper file
  bytes must hash to the recorded SHA-256 at construction and
  before every spawn; unqualified/missing/replaced refuses every
  operation with zero spawns. Test injection is explicit and
  separated from production.
- Unimplemented capability is explicit: Windows handle inspection
  (ADS, ACL/owner/protected-DACL, persistent `LockFileEx`, anchor
  lifecycle) returns `inspection_unknown` until implemented to
  contract and qualified on real Windows. No clean-looking success
  for unobserved security properties.
- Provenance: source/behaviour/protocol provenance is recorded in
  `apps/local-node-daemon/docs/artifact-provenance.md` and
  `native/README.md`; the build depends on nothing upstream, so
  the dependency inventory is the zero-dependency `Cargo.lock`.
  Apache-2.0 attribution for the reference behaviour stays in
  `apps/local-node-daemon/NOTICE`, scoped to that allowlisted
  behaviour; no upstream code is reproduced or linked, and
  Relaycast's exclusion is architectural/provenance, not
  licence-driven.

## Consequences

- Gate 3 qualification must still prove, on Windows with a
  dedicated home/thread: proxy joins the exact existing session,
  env provenance observation (or the seam stays refused), the
  Windows durability matrix, and the exact binary digest. Until
  then production stays `native_unavailable`.
- Behaviour drift risk moves from dependency pinning to protocol
  conformance: a Codex version change re-runs qualification.
- The daemon keeps a single writer for journal/ACK; the helper
  holds no state between invocations (persistent lock remains an
  open design item, not silently assumed).

## Alternatives considered

- Depend on the pinned crate with features trimmed: rejected,
  Relaycast remains in the graph (Step A evidence).
- Vendor/fork the upstream seam modules: rejected on provenance
  and maintenance grounds — it would widen the imported surface
  beyond the allowlist and blur the queue/admission boundary;
  public protocol suffices. (Not a licence rejection: Relaycast
  at `a7433eb2` is Apache-2.0.)
- Fresh app-server per operation: rejected in review, loaded
  state belongs to the existing process.
