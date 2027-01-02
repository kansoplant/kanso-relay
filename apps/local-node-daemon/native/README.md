# Native helper — direct upstream reuse facade

`kanso-native-helper` is the native artifact for the Local Node
Daemon Codex seam plus the Windows durability primitives. It
directly links the pinned upstream crate `agent-relay-node`
(`AgentWorkforce/relay` at
`6c500d5f3b5f1407c476ad84a647087d1840c73a`, `crates/relay-node`,
Apache-2.0) as a Cargo git dependency with
`default-features=false` (upstream binaries excluded), in an
isolated `[workspace]`. Decision record:
`../../../docs/adr/0047-native-helper-direct-upstream-reuse.md`
(supersedes ADR-0045). The Relaycast dependency in the upstream
build graph is the `packages/sdk-rust` client SDK (Apache-2.0,
library-only, rev `a7433eb24ab42d1106bf6a52edb956051a370cc5`):
not a server, not a queue, never named or instantiated by KANSO
code. KANSO Relay owns queue, admission, claim, journal and ACK.

## What is reused, what is KANSO-owned

Reused directly, only through `src/upstream.rs` (the one module
naming upstream symbols; allowlist in `../src/codex-b/contract.mjs`,
denied module paths source-scanned in tests):

- existing-session connection: `SystemRunner::proxy_in_account`
  joins the already-running app-server for the exact home with
  the configured absolute Codex executable (no default, no PATH
  lookup). A fresh server is never started and a thread is never
  spawned/resumed to force it loaded. The upstream proxy
  inherits this process's environment, so the helper scrubs its
  own env to an allowlist (credential overrides removed, both
  `CODEX_HOME` and `CODEX_SQLITE_HOME` pinned) before connecting,
- loaded-thread observation (`try_loaded_threads`), read-thread
  (`threads::read_one`; no model/policy upstream, reported null),
- send only into an already-loaded thread (`send_if_loaded`,
  `Hide::Never`) under the JS final-gate deadline: request
  carries `messageId = correlationId` and `validUntilMs` (the
  min(permission, Pool lease) expiry, narrowed at spawn to at
  most 25s — the spawn grant never carries the full lease
  lifetime). Spawned children receive only OS start variables
  with a deterministic system `PATH`, no daemon secret, and an
  explicit cwd. The helper
  refuses `permit_expired` before connecting, recomputes the
  timeout from the absolute deadline after proxy startup, and
  enforces the deadline again at the turn/start write itself
  (`src/send_gate.rs` wraps the proxy stream and forwards no
  turn byte once expired). The helper is one-shot, so a
  revocation shortening validity after spawn cannot reach it;
  that residual is not claimed closed. Outcomes: submitted /
  thread-not-loaded / refused (proven not submitted) /
  `submit_ambiguous` (never resend),
- rollout summary `load`/`turn_for` corroborating the KANSO
  receipt (below); `idle()`/`recorded()` alone prove nothing,
- process/session verification composed with KANSO Windows
  facts, binding pid, creation stamp, exact canonical image,
  home and thread: upstream session table, uid, live thread,
  running server for the home, trusted executable, login
  problem, and the target process's actual environment as the
  upstream `ProcessTable` reads it (PEB on Windows).
  `envProvenance` is `verified` only when that read shows both
  pinned homes exactly with no credential override; unreadable
  or non-matching env stays `unknown` and preflight blocks.
  Argument strings are never parsed as environment.

KANSO-owned (no upstream contract): the facade protocol
(`kanso-native-helper/1`, `abiVersion: 1` — not an upstream ABI),
`describe` capability handshake, rollout trailer + hash-chain
receipt (authoritative; upstream turn id must agree), and the
Windows durability primitives (handle-based Win32:
`inspectByHandle`, persistent `lockHold`, guarded append,
protected creation, anchor lifecycle, `MoveFileExW` replace; a
NULL DACL is reported as an explicit Everyone-full ACE with
`protectedDacl: false`, unparseable ACE types refuse as
`inspection_unknown`).

Not included, by design: any Relaycast client, message
server/queue, fleet, plugins, telemetry, sandbox widening,
model switching, session spawn, steer, auto-approval.

## Protocol

One JSON request on stdin, one JSON response on stdout, then exit
— except `lockHold`, the one persistent op. Ops: `describe`,
`loadedThreads`, `readThread`, `sendIfLoaded`, `rolloutState`,
`observeReceipt`, `inspectByHandle`, `lockHold`,
`appendWriteThrough`, `flushFile`, `createProtected`,
`writeAnchorTmp`, `flushAnchorTmp`, `moveReplace`, `readAnchor`,
`removeTmp`, `verifyProcess` (`describe` also lists them and reports the
facade protocol/ABI, upstream pin, `nativeLinked: true`,
`relaycastBuildDependency: true`,
`relaycastClientInstantiated: false`, session mode, Hide,
loaded-only, platform, `inspection: "handle"` plus
`inspectionAvailable`, true only in the Windows build; elsewhere
every primitive op fails closed with `native_unavailable`). The
builder observes describe only after the helper digest matches —
unpinned bytes are never executed — bounded to 5s with a
scrubbed environment. Errors carry `code`, `detail`,
numeric Win32 `errno` when the OS produced one, and
`provenNotSubmitted`; guard refusals keep their distinct
`guard_*` reason as the code. `sendIfLoaded` requires
`messageId` (= correlationId), `validUntilMs` and
`codexExecutable`; not-loaded/refused/`permit_expired` are
proven not submitted, ambiguity is `submit_ambiguous` and must
never be resent. `observeReceipt` returns `upstreamTurnId`
alongside the hash chain; disagreement is `receipt_mismatch`. Binary payloads travel as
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
`available: false` (fail-closed `native_unavailable`) until the
builder has matched the digest, observed a qualifying describe,
and Gate 3 qualification records the exact binary SHA-256 with
`qualified: true`; the digest is re-verified before every spawn
and every operation refuses while unqualified/missing/replaced.
Building this crate alone enables nothing.

## Build (Windows qualification machine)

`Cargo.lock` is committed and pins the exact upstream rev;
builds and tests run `--locked` so the dependency closure
cannot drift silently. The facade compiles and its unit tests
pass on Linux; the Windows build and live qualification below
still happen on the Windows machine:

```powershell
cargo tree --locked --manifest-path native/kanso-native-helper/Cargo.toml
cargo build --release --locked --manifest-path native/kanso-native-helper/Cargo.toml
cargo test --locked --manifest-path native/kanso-native-helper/Cargo.toml
```

Record with the artifact: Rust toolchain version, target triple,
build command, `Cargo.lock` hash, `cargo tree` output, the
licence inventory for every crate in the graph (including the
Relaycast client SDK build dependency), binary SHA-256, and
this repo revision. Any upstream signature drift at the pin is
fixed in `src/upstream.rs` only, then re-reviewed. Qualification
evidence still required: proxy joins the exact existing session,
deadline/outcome mapping on a dedicated home/thread, process env
provenance observation, the frozen Windows guard/lock/ordering/
crash matrix and the P4/P5 schema cases on real Windows/NTFS.
Until Gate 3 passes, `HelperNativeTransport` stays
`available: false`, power-loss durability is not claimed, and
namespace persistence stays unqualified. The mechanism to
qualify is write-through move + parent-directory
`FlushFileBuffers` after every namespace change; the claim is
recorded only via the `namespaceQualified` pin after Gate 3
evidence on the exact machine scope.
