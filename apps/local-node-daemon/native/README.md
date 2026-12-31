# Native helper — minimal Rust extraction (Step A)

`kanso-native-helper` is the native artifact for the Local Node
Daemon Codex seam plus the Windows durability primitives. It exists
because the AgentWorkforce/relay crate at the frozen pin
(`6c500d5f3b5f1407c476ad84a647087d1840c73a`) pulls Relaycast into its
build graph even with `default-features=false`, and Relaycast (the
upstream message server) must not enter KANSO's core: KANSO Relay owns
queue, admission, claim, journal and ACK.

## What was extracted, what was not

Extracted behaviour (allowlist in `../src/codex-b/contract.mjs`),
reimplemented in dependency-free Rust against public interfaces:

- loaded-thread observation (`thread/loaded/list`),
- read-thread observation (`thread/read`),
- send only into an already-loaded thread (`turn/start`, visible
  turn — the `Hide::Never` equivalent; no resume/start to force a
  thread loaded, no steer, no queue-send, no auto-approval),
- rollout idle/busy/hidden-waiting/approval observation and receipt
  search by exact command marker,
- exact process identity on Windows (pid + creation time + image),
- Windows durability primitives: handle-based inspect, append with
  `FILE_FLAG_WRITE_THROUGH` + `FlushFileBuffers`, `MoveFileExW`
  replace (no write-through flag), protected owner-only DACL creation
  via SDDL `SECURITY_ATTRIBUTES`.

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
`qualified: true` with that hash. Building this crate alone enables
nothing.

## Build (Windows qualification machine)

```powershell
cargo build --release --manifest-path native/kanso-native-helper/Cargo.toml
cargo test --manifest-path native/kanso-native-helper/Cargo.toml
```

Record with the artifact: Rust toolchain version, target triple,
build command, binary SHA-256, and this repo revision. Qualification
evidence still required: the frozen Windows guard/lock/ordering/crash
matrix and the P4/P5 schema cases on real Windows/NTFS with a
dedicated test home/thread. Known gaps for that matrix: reparse-tag
and ADS enumeration in `inspectByHandle` are sentinel-level until the
exact `FileAttributeTagInfo`/`FindFirstStreamW` surface is pinned by
qualification, and `LockFileEx` single-writer needs a persistent
helper process (this one-shot CLI cannot hold the lock for the daemon
lifetime) — both stay fail-closed claims until then.
