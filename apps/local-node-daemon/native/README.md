# Native helper — minimal Rust extraction (Step A)

`kanso-native-helper` is the native artifact for the Local Node
Daemon Codex seam plus the Windows durability primitives. It exists
because the AgentWorkforce/relay crate at the frozen pin
(`6c500d5f3b5f1407c476ad84a647087d1840c73a`) pulls Relaycast into its
build graph even with `default-features=false`, and Relaycast (the
upstream message server) must not enter KANSO's core: KANSO Relay owns
queue, admission, claim, journal and ACK. This exclusion is
architectural/provenance, not licence-driven: Codex review confirmed
Relaycast at revision `a7433eb2` is Apache-2.0, not BUSL-1.1.

## What was extracted, what was not

Extracted behaviour (allowlist in `../src/codex-b/contract.mjs`),
reimplemented in dependency-free Rust against public interfaces:

- existing-session connection only: `codex app-server proxy` joins
  the already-running app-server for the exact home, with a
  scrubbed environment (allowlist inheritance, credential overrides
  removed, both `CODEX_HOME` and `CODEX_SQLITE_HOME` pinned). A
  fresh `app-server --listen stdio://` is never started. The proxy
  tunnels raw bytes to the control socket, so the helper speaks
  WebSocket through it (HTTP Upgrade, masked text frames, one
  JSON-RPC message per frame; `src/ws.rs`) — newline JSON is only
  the `stdio://` transport and would never be answered here,
- loaded-thread observation (`thread/loaded/list`),
- read-thread observation (`thread/read`),
- send only into an already-loaded thread (`turn/start`, visible
  turn — the `Hide::Never` equivalent; no resume/start to force a
  thread loaded, no steer, no queue-send, no auto-approval),
- rollout observation (idle only on an authoritative terminal
  event) and receipt observation over the exact suffix after the
  pinned snapshot, hash-chained from observed bytes, matching the
  exact binding trailer,
- exact process observation on Windows (pid + creation time +
  image, structured); target-process environment provenance is not
  observed and is reported `unknown`, never asserted,
- Windows durability primitives: append with
  `FILE_FLAG_WRITE_THROUGH` + `FlushFileBuffers`, `MoveFileExW`
  replace (no write-through flag), protected owner-only DACL
  creation via SDDL `SECURITY_ATTRIBUTES`. Handle inspection is
  NOT implemented to contract and returns `inspection_unknown`.

Not included, by design: Relaycast, any message server/queue, fleet,
plugins, telemetry, sandbox widening, model switching, session spawn.

Zero Cargo dependencies: `cargo tree` must show only this crate. Any
future dependency needs a provenance review first
(`../docs/artifact-provenance.md`).

## Protocol

One JSON request on stdin, one JSON response on stdout, then exit.
Ops: `describe`, `loadedThreads`, `readThread`, `sendIfLoaded`,
`rolloutState`, `observeReceipt`, `inspectByHandle`,
`appendWriteThrough`, `moveReplace`, `createProtected`,
`verifyProcess`. Errors carry `code` and `provenNotSubmitted`;
`sendIfLoaded` refusal for a not-loaded thread is proven not
submitted, anything after the loaded check is `submit_ambiguous`.

The JS side is `../src/codex-seam/helper-transport.mjs`. It stays
`available: false` (fail-closed `native_unavailable`) until Gate 3
qualification records the exact binary SHA-256 and the caller passes
`qualified: true` with that hash; the digest is verified against
the exact file bytes at construction and before every spawn, and
every operation refuses while unqualified/missing/replaced.
Building this crate alone enables nothing. Decision record:
`../../../docs/adr/0045-native-helper-reimplementation.md`.

## Build (Windows qualification machine)

```powershell
cargo build --release --manifest-path native/kanso-native-helper/Cargo.toml
cargo test --manifest-path native/kanso-native-helper/Cargo.toml
```

Record with the artifact: Rust toolchain version, target triple,
build command, binary SHA-256, and this repo revision. Qualification
evidence still required: proxy joins the exact existing session,
process env provenance observation, the frozen Windows
guard/lock/ordering/crash matrix and the P4/P5 schema cases on real
Windows/NTFS with a dedicated test home/thread. Known gaps:
`inspectByHandle` returns `inspection_unknown` (ADS enumeration,
handle-observed ACL/owner/protected-DACL, reparse tag and the
anchor lifecycle are unimplemented), and `LockFileEx` single-writer
needs a persistent helper process (this one-shot CLI cannot hold
the lock for the daemon lifetime) — all fail closed until then.
