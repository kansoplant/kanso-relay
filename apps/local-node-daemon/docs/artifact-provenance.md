# Native artifact provenance — Codex seam (packet §4C)

Status: **helper source exists, no binary qualified or run live.**
Step A found the pinned crate pulls Relaycast into its build graph
even with `default-features=false`. Owner-approved direction
(2026-12-31): extract the minimal seam behaviour into
`native/kanso-native-helper`, a zero-dependency Rust reimplementation
over the public Codex app-server protocol plus Win32 durability
primitives, excluding Relaycast entirely. That exclusion is
architectural/provenance, not licence-driven: Codex review
confirmed Relaycast at revision `a7433eb2` is Apache-2.0, not
BUSL-1.1; KANSO Relay keeps queue/admission, so no second message
server/queue enters the core. Production stays
fail-closed (`native_unavailable`) until Gate 3 qualification on
Windows records the exact binary SHA-256. Nothing here claims native
Windows/Codex behaviour yet.

## Frozen upstream pin (contract freeze v1)

| Item | Value |
| --- | --- |
| Repository | `AgentWorkforce/relay` |
| Revision | `6c500d5f3b5f1407c476ad84a647087d1840c73a` |
| Cargo features | `default-features=false` |
| Licence scope | Allowlisted behaviour reference is Apache-2.0; attribution in `../NOTICE`. Relaycast at `a7433eb2` is Apache-2.0, not BUSL-1.1 |
| Excluded | Relaycast (architectural/provenance exclusion, not licence), telemetry, plugins, steer, queue-send, spawn (`send_to_spawned`), auto-accept approval |
| Send route | send-if-loaded only, always `Hide::Never`, into the existing session via `app-server proxy` |
| API allowlist | `SEAM_ALLOWLIST` in `../src/codex-b/contract.mjs` (behaviour allowlist) |
| Implementation | ADR-0045: zero-dependency Rust reimplementation over public protocol/Win32; **no upstream crate depended on, linked or attested** (`nativeLinked: false`) |
| Unqualified | Windows handle inspection and the journal/anchor primitives are implemented (helper ops + `src/durability/helper-primitives.mjs` adapter) but unqualified; process env provenance (`unknown`), proxy/session and the frozen guard/lock/ordering/crash matrix — all fail closed until Gate 3 reruns on real Windows/NTFS |

Bumping the pin, the feature set, the Codex version, model,
policy, home or thread is a spec change that re-runs the
relevant qualification matrix; it is never a revision-string
edit. The adapter enforces the freeze at construction: a
transport whose `describe()` provenance does not match the pin
above is rejected before it can submit.

## Build/rebuild plan (Gate 3, Windows)

1. Build only this repository's helper:
   `cargo build --release --locked --manifest-path native/kanso-native-helper/Cargo.toml`
   on the Windows qualification machine. There is no upstream
   checkout and no upstream dependency; `Cargo.lock` is
   zero-dependency and `cargo tree` must show only
   `kanso-native-helper`. Any future dependency stops the gate
   for a provenance review (licence inventory and
   architectural/provenance boundary — the Relaycast/message-server
   surface stays out of KANSO's core by design) before it may
   enter the graph.
2. Record artifact provenance with the binary: reference pin
   above, Rust toolchain version, target triple, build command,
   `Cargo.lock` hash, binary SHA-256, and this repository's git
   revision. The daemon enforces the recorded digest against the
   exact file bytes before every spawn.
3. Rebuild reproducibility: a second clean build from the same
   revision/lockfile/toolchain must produce the same dependency
   graph; binary hash differences must be explained
   (timestamps/paths) before the artifact is trusted for canary.
4. Attribution for the reference behaviour stays in `../NOTICE`,
   scoped to the allowlisted behaviour. No upstream linked
   artifact is claimed anywhere.

## Qualification evidence required (Gate 3)

On Windows with a dedicated test home/thread/workspace and
synthetic nonce payloads only: exact binding submits once;
wrong registration/recipient/home/thread/workspace/model/policy
refuses with send count 0; busy, hidden-waiting and
approval-pending defer without burning an attempt; quota-low
defers, quota-exhausted mid-turn holds with checkpoint and no
resubmit to another home; torn rollout refuses before submit or
is in_doubt after; receipt mismatch is in_doubt; crash after
submit reconciles by receipt; process recycle is detected by
pid+start-time+executable verification. Linux unit tests in
`test/codex-seam/` and `test/pool/` cover the same decision
logic against a simulated seam — they are not a substitute for
this native evidence.

## Successor identity (R1)

Gate 0 has not passed for the successor identity (tk9). The
historical tk7 provisioning is evidence only; no token,
registration or lease is inherited. The Pool refuses acquire
for an unregistered successor registration with
`successor_not_qualified`, and the adapter's expected binding
must name the exact requalified registration before any live
admission.
