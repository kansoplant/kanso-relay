# Native artifact provenance — Codex seam (packet §4C)

Status: **helper source links the pinned upstream crate,
compiles with Rust tests passing on Linux, and commits a real
`Cargo.lock`; no Windows binary is qualified or run live.** PR #131 finding 7
verification at the pin settled the ADR-0045 premise: the crate
is `agent-relay-node` (`crates/relay-node`, Apache-2.0,
`publish=false`), a direct git dependency is feasible with
`default-features=false` excluding the upstream binaries, and
the Relaycast build-graph dependency is the `packages/sdk-rust`
client SDK (Apache-2.0, library-only) — not a server, not a
queue. ADR-0047 supersedes ADR-0045: the helper links the crate
directly through one allowlisted facade module, KANSO keeps
queue/admission/claim/journal/ACK, and no Relaycast client is
instantiated. Production stays fail-closed
(`native_unavailable`) until Gate 3 qualification on Windows.
Every spawned child receives a narrow spawn grant: OS start
variables only, deterministic system `PATH` (never inherited),
no daemon secret, explicit cwd; the send grant handed to the
helper is capped at spawn to 25s. Nothing here claims native
Windows/Codex behaviour yet.

## Frozen upstream pin (contract freeze v1)

| Item | Value |
| --- | --- |
| Repository | `AgentWorkforce/relay` |
| Revision | `6c500d5f3b5f1407c476ad84a647087d1840c73a` |
| Crate | `agent-relay-node` at `crates/relay-node`, library `agent_relay_node`, Apache-2.0, `publish=false` |
| Cargo features | `default-features=false` (default `production-binaries` + `relay-cli` off; upstream bins excluded) |
| Relaycast | Client SDK `packages/sdk-rust` at `a7433eb24ab42d1106bf6a52edb956051a370cc5`, Apache-2.0, build-graph dependency only; no types named, no client instantiated (`relaycastBuildDependency: true`, `relaycastClientInstantiated: false`) |
| Excluded | Telemetry, plugins, steer, queue-send, spawn (`send_to_spawned`/`send_spawned`), auto-accept approval, fleet, any upstream server/queue surface |
| Send route | `send_if_loaded` only, always `Hide::Never`, existing session via `SystemRunner::proxy_in_account`, configured absolute `codexExecutable`, final-gate `validUntilMs` deadline narrowed at spawn to ≤25s (`permit_expired` before connecting) |
| API allowlist | `SEAM_ALLOWLIST` in `../src/codex-b/contract.mjs`; named only in `native/kanso-native-helper/src/upstream.rs`, denied module paths source-scanned |
| Implementation | ADR-0047 direct linkage + KANSO facade (protocol `kanso-native-helper/1`, `abiVersion: 1` facade ABI, observed `describe` qualification after digest match, trailer/hash-chain receipt corroborated by upstream turn id, Windows durability) |
| Unqualified | Windows compilation/qualification, Windows handle inspection and journal/anchor primitives, process env provenance, proxy/session, deadline/outcome mapping on a real home, and the frozen guard/lock/ordering/crash matrix — all fail closed until Gate 3 reruns on real Windows/NTFS. Live model/policy come from the session observation seam (ADR-0047), unqualified on Windows until Gate 3 |

Bumping the pin, the feature set, the Codex version, model,
policy, home or thread is a spec change that re-runs the
relevant qualification matrix; it is never a revision-string
edit. Qualification is observed: the builder matches the helper
digest first (unpinned bytes are never executed), spawns
`describe` bounded to 5s with a scrubbed environment, and
compares every capability field before any native or server
write. Config `abiVersion` alone qualifies nothing.

## Build/rebuild plan (Gate 3, Windows)

1. Verify the committed lockfile and record the closure first:
   `cargo tree --locked`, and a licence
   inventory for every crate in the graph (including the
   Relaycast client SDK), then
   `cargo build --release --locked --manifest-path native/kanso-native-helper/Cargo.toml`
   and `cargo test` on the Windows qualification machine. Any
   upstream signature drift at the pin is fixed in
   `src/upstream.rs` only and re-reviewed; any new dependency
   beyond the recorded closure stops the gate for provenance
   review before it may enter the graph.
2. Record artifact provenance with the binary: pin above, Rust
   toolchain version, target triple, build command, `Cargo.lock`
   hash, `cargo tree` output, licence inventory, binary SHA-256,
   and this repository's git revision. The daemon enforces the
   recorded digest against the exact file bytes before every
   spawn and observes `describe` from exactly those bytes.
3. Rebuild reproducibility: a second clean build from the same
   revision/lockfile/toolchain must produce the same dependency
   graph; binary hash differences must be explained
   (timestamps/paths) before the artifact is trusted for canary.
4. Attribution stays in `../NOTICE` (linked crate, Copyright
   2025 Agent Workforce Incorporated; Relaycast SDK build
   dependency). Before distribution the NOTICE carries the full
   Apache-2.0 text plus the generated inventory.

## Qualification evidence required (Gate 3)

On Windows with a dedicated test home/thread/workspace and
synthetic nonce payloads only: describe matches the recorded
capability from the digest-matched binary; exact binding submits
once; wrong registration/recipient/home/thread/workspace/model/
policy refuses with send count 0; expired/too-close deadline
refuses `permit_expired` before connecting; busy,
hidden-waiting and approval-pending defer without burning an
attempt; quota-low defers, quota-exhausted mid-turn holds with
checkpoint and no resubmit to another home; torn rollout refuses
before submit or is in_doubt after; receipt trailer/chain vs
upstream turn-id disagreement is in_doubt; crash after submit
reconciles by receipt; process recycle is detected by
pid+start-time+executable verification composed with upstream
session facts. Linux unit tests in `test/codex-seam/`,
`test/launcher/` and `test/pool/` cover the same decision logic
against simulated seams — they are not a substitute for this
native evidence.

## Successor identity (R1)

Gate 0 has not passed for the successor identity (tk9). The
historical tk7 provisioning is evidence only; no token,
registration or lease is inherited. The Pool refuses acquire
for an unregistered successor registration with
`successor_not_qualified`, and the adapter's expected binding
must name the exact requalified registration before any live
admission.
