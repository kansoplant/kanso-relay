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
- Windows durability primitives (handle-based Win32, zero
  dependencies): `inspectByHandle` (reparse tag, hardlink count,
  volume+file-id identity, owner/DACL ACEs with protected flag,
  ADS names, GUID final path — all observed on the opened handle
  except stream enumeration, which is path-based in the native
  plan and runs while the handle is held), persistent `lockHold`
  (`LockFileEx` exclusive/fail-immediately, share mode 0), guarded
  append (`FILE_FLAG_WRITE_THROUGH` + `FlushFileBuffers`, optional
  same-handle reparse/hardlink/ADS/ACL guard before any byte is
  written), protected owner-only DACL creation via SDDL
  `SECURITY_ATTRIBUTES`, anchor tmp write/flush/read/remove, and
  `MoveFileExW` replace (no write-through flag). A NULL DACL is
  reported as an explicit Everyone-full ACE with
  `protectedDacl: false` so policy refuses it; unparseable ACE
  types refuse as `inspection_unknown` instead of reading absent.

Not included, by design: Relaycast, any message server/queue, fleet,
plugins, telemetry, sandbox widening, model switching, session spawn.

Zero Cargo dependencies: `cargo tree` must show only this crate. Any
future dependency needs a provenance review first
(`../docs/artifact-provenance.md`).

## Protocol

One JSON request on stdin, one JSON response on stdout, then exit
— except `lockHold`, the one persistent op. Ops: `describe`,
`loadedThreads`, `readThread`, `sendIfLoaded`, `rolloutState`,
`observeReceipt`, `inspectByHandle`, `lockHold`,
`appendWriteThrough`, `flushFile`, `createProtected`,
`writeAnchorTmp`, `flushAnchorTmp`, `moveReplace`, `readAnchor`,
`removeTmp`, `verifyProcess` (`describe` also lists them and
reports `inspection: "handle"` plus `inspectionAvailable`, true
only in the Windows build; elsewhere every primitive op fails
closed with `native_unavailable`). Errors carry `code`, `detail`,
numeric Win32 `errno` when the OS produced one, and
`provenNotSubmitted`; guard refusals keep their distinct
`guard_*` reason as the code. `sendIfLoaded` refusal for a
not-loaded thread is proven not submitted, anything after the
loaded check is `submit_ambiguous`. Binary payloads travel as
strict padded base64 (`bytesBase64`); `appendWriteThrough` keeps
the legacy `text` field and refuses when both are present. ACL
policy travels only as nested `guard: {ownerSid, allowSystem}`
(mandatory for `appendWriteThrough`, `flushFile`,
`createProtected`, `writeAnchorTmp`; legacy top-level policy
fields refuse `invalid_request`), and append/flush also require
`expectedIdentity` + `expectedFinalPath` pinned at open and
re-verified on the exact handle before writing/flushing —
mismatch refuses `guard_identity_swap`.

`lockHold {path, readyPath}` lifecycle: the request is one JSON
line and stdin stays open. The helper opens/creates the lock file
(`OPEN_ALWAYS`, `FILE_FLAG_OPEN_REPARSE_POINT`, share mode 0 —
provisioning owns creating it protected beforehand; a reparse
point or directory refuses), takes `LockFileEx`
exclusive/fail-immediately over the whole file, writes
`readyPath` as `{"locked":true}`, prints one ok JSON line, then
polls a file inbox beside `readyPath`: the parent publishes
`<readyPath>.req-<16 hex>` by temp-sibling + rename (synchronous
file I/O, because the parent blocks its event loop while waiting
and an async stdin write queued behind the initial line could
never flush), journal/anchor mutations dispatch inside this
holder process, so their lifetime is tied to the `LockFileEx`
owner and cannot outlive it in an independent worker; the
request file is consumed before dispatch by an atomic rename
to a `.claimed` sibling outside the inbox pattern — if that
rename fails the mutation is not dispatched, the envelope
reports proven-not-submitted, and the holder never retries
that request on a later poll — and the envelope is renamed
into `<readyPath>.res-<16 hex>`. A `<readyPath>.release`
sibling or stdin EOF (parent
death closes the pipe) unlocks, deletes `readyPath`, prints a
released line and exits 0; process death releases the lock via
the OS regardless. On any failure it writes `readyPath` as
`{"locked":false,"errno":N}`, leaves that file in place for the
parent to read and delete, prints an error line and exits
nonzero. `readyPath` must differ from `path`.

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
Windows/NTFS with a dedicated test home/thread. The Windows
primitives above are implemented but **unqualified**: the Step A
build passed while the 36-case matrix was blocked on the missing
inspector/lock holder/anchor lifecycle, and that matrix must be
rerun against this binary before any of it is trusted. Until
Gate 3 passes, `HelperNativeTransport` stays `available: false`,
power-loss durability is not claimed, and namespace persistence
stays unqualified — `FlushFileBuffers` proves a file flush only.
