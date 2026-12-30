# Native artifact provenance — Codex seam (packet §4C)

Status: **no native binary has been built, linked or run.** This
document freezes what the future Windows artifact must prove
before Gate 3 qualification; the code shipped today is the
adapter/Pool logic around a fail-closed `native_unavailable`
transport (`src/codex-seam/`), tested on Linux with a simulated
seam. Nothing here claims native Windows/Codex behaviour.

## Frozen upstream pin (contract freeze v1)

| Item | Value |
| --- | --- |
| Repository | `AgentWorkforce/relay` |
| Revision | `6c500d5f3b5f1407c476ad84a647087d1840c73a` |
| Cargo features | `default-features=false` |
| Licence scope | Apache-2.0 parts only; attribution in `../NOTICE` |
| Excluded | BUSL-1.1 / Relaycast, telemetry, plugins, steer, queue-send, spawn (`send_to_spawned`), auto-accept approval |
| Send route | `relay::codex::app_server::send_if_loaded` only, always `Hide::Never` |
| API allowlist | `SEAM_ALLOWLIST` in `../src/codex-b/contract.mjs` |

Bumping the pin, the feature set, the Codex version, model,
policy, home or thread is a spec change that re-runs the
relevant qualification matrix; it is never a revision-string
edit. The adapter enforces the freeze at construction: a
transport whose `describe()` provenance does not match the pin
above is rejected before it can submit.

## Build/rebuild plan (Gate 3, Windows)

1. Fetch the upstream repository at exactly the pinned revision
   on the Windows qualification machine; record the checkout
   commit and a clean-tree check.
2. Build the native transport crate that implements the
   `src/codex-seam/native-transport.mjs` port (loaded threads,
   read thread, exact process verify, rollout state,
   `send_if_loaded`/`Hide::Never`, receipt observe) depending on
   the pinned crate with `default-features=false`. No other
   upstream feature may be enabled to make the build pass; a
   build that needs one stops the gate for a spec decision.
3. Generate the dependency/license inventory from the resolved
   `Cargo.lock` of that exact build (every crate, version,
   licence expression, source). Any BUSL-1.1, telemetry or
   plugin component in the resolved graph fails the build.
   Append the inventory and upstream copyright notices to
   `../NOTICE` in the same change that first ships the binary.
4. Record artifact provenance with the binary: upstream pin,
   feature flags, Rust toolchain version, target triple, build
   command, `Cargo.lock` hash, binary SHA-256, and the git
   revision of this repository that the adapter code came from.
5. Rebuild reproducibility: a second clean build from the same
   pin/lockfile/toolchain must produce the same dependency graph;
   binary hash differences must be explained (timestamps/paths)
   before the artifact is trusted for canary.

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
