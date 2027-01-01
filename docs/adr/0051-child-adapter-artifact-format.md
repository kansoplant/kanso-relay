# ADR-0051 — Child-adapter artifact is a single self-contained module

Status: proposed for Codex review (PR #133 execution-closure
finding 3 and comment-separated import finding 2, local-node
runtime plan v0.5). No merge, deploy,
provisioning, dry-run, real message or cutover in this slice;
the legacy route stays main.

## Context

The qualified Windows suspended-child adapter ships as a
separately qualified artifact loaded by
`apps/local-node-daemon/src/runtime/child-artifact-loader.mjs`.
The previous slice pinned the whole artifact tree with a config
manifest (exact file set, every digest, no symlink), but then
loaded the entry with an unrestricted `import(path)`. The
manifest therefore pinned a directory listing, not the
execution closure: a perfectly matching one-file manifest whose
entry imported `../outside.mjs`, an absolute file, a package
resolved above the root, or a dynamically imported module
executed unpinned code, and hash-then-import-by-path left a
replacement window between verification and execution for the
entry and every dependency.

The adapter contract itself is unchanged and narrow:
`describe()` must report the exact protocol/ABI/platform/
capabilities handshake, and `createChildAdapter(...)` returns
`{createSuspended(spec)}` (suspended, in the kill-on-close Job
Object, with resume/terminateTree/verifyExit). No real artifact
exists yet, so the supported format can be defined now instead
of accommodating arbitrary module trees.

## Decision

The supported artifact format is
`kanso-child-adapter-artifact/1`
(`child-artifact-format.mjs`), enforced fail-closed before any
artifact code executes:

- Exactly one executable JS module: the manifest entry, a
  single self-contained `.mjs` file. The only other files
  allowed in the pinned tree are native binaries (`.exe` /
  `.dll`). A second JS/JSON/WASM/addon/data file refuses as
  `artifact_format_unsupported`. The same-root manifest checks
  (extra/missing/altered/symlinked files refuse, entry bound to
  its pin) are kept unchanged.
- The entry may statically import only an allowlist of `node:`
  builtins that cannot load code or spawn processes
  (`node:fs`, `node:crypto`, `node:stream`, `node:path`, …).
  Relative, absolute, `file:`/`data:` and bare package
  specifiers, non-allowlisted builtins (`node:child_process`,
  `node:module`, `node:vm`, `node:worker_threads`, network
  builtins, …), dynamic `import()`, `import.meta`, import
  assertions/attributes (`assert {}` / `with {}` — no
  allowlisted builtin needs them, and they are the JSON/WASM
  loading path the format excludes), `require`/`createRequire`,
  `eval`, `Function`, `dlopen` and similar loader escapes
  refuse before execution. Enforcement is grammar-aware, not a
  spelling scan: a hand-written lexer
  (`child-artifact-lexer.mjs`, with syntactic context in
  `child-artifact-lexer-context.mjs`) tokenises the exact
  verified bytes as the ECMAScript grammar does — comments and
  line breaks are trivia between any two tokens, string and
  identifier escapes are decoded, template substitutions are
  code while template raw text, comments and regex literals
  are not, and regex-vs-division is decided from tracked
  paren/brace/colon context — and `child-artifact-source.mjs`
  then judges every import/export declaration and import
  expression in the token stream. A comment between `from` and
  the specifier quote or between `import` and `(` therefore
  hides nothing, and neither do escapes
  (`"node\u003afs"` is judged as the specifier it spells,
  `ev\u0061l` as the identifier it spells). Where the lexer
  cannot tokenise unambiguously — unterminated
  string/comment/template/regex, invalid escapes, unbalanced
  brackets, HTML-like comments, a regex literal whose classic
  and v-flag character-class readings end at different
  boundaries, a `/` after a brace context it could not
  classify — it refuses the format instead of guessing. No
  parser dependency is added: the daemon ships dependency-free,
  `typescript` in this repo is a devDependency only (using it
  would add a runtime dependency to the daemon for one gate),
  and `acorn` is present only as an undeclared transitive
  package, so neither is available to the shipped daemon
  without a new dependency decision.
- The entry executes from its exact verified bytes via a
  `data:` URL, never by path. Replacing the entry file after
  verification cannot change the code that runs, a `data:`
  module has no relative resolution to escape through, and the
  next load refuses the replaced file's digest.
- Native code is never resolved by the artifact itself.
  `createChildAdapter({platform, nativeArtifacts, host})`
  receives the pinned native inventory (manifest-relative path
  + digest, never an absolute path to resolve) and
  `host.spawnPinnedNative(relPath, args, options)` as the only
  native execution path. The host re-reads and re-hashes every
  pinned native file (the `.exe` and its `.dll` closure)
  immediately before spawning, refuses any mismatch, symlink or
  missing file, and spawns shell-free with validated
  args/cwd/env/stdio. A native binary replaced after load is
  therefore refused at spawn.

## Consequences

- The executable closure is exactly: the verified entry bytes,
  the allowlisted Node builtins of the daemon's own runtime,
  and the manifest-pinned native files, plus OS system DLLs
  the native binary itself loads. Qualification of the pinned
  bytes remains the trust decision: artifact code runs
  in-process and the format scan is a conformance gate, not a
  sandbox against deliberately malicious qualified code.
- Residual native window: spawn is by path, so between the
  host's re-hash and `CreateProcess` a principal with write
  access to the artifact root could still swap the binary.
  Qualification must therefore require the artifact root ACL to
  deny write/delete to non-operator principals; a future
  handle-based native launch can close the window entirely.
  The JS entry has no such window.
- An artifact that needs more than the allowlist (a second JS
  module, a network builtin, direct `child_process`) needs a
  format revision and re-qualification, not a config change.
- Tests simulate the artifact in a temp tree (platform
  `win32`): outside-root/absolute/package/bare/non-allowlisted
  imports, dynamic import, `require`/`eval`/`Function`/`dlopen`
  and non-entry executable files refuse before execution;
  comment-separated static and dynamic imports of an absolute
  file URL (and the other comment/line-break/escape spellings,
  import attributes, `import.meta` with comments, computed
  `constructor`/`binding` access, dynamic import inside a
  template substitution) refuse with neither the entry nor the
  outside module executing, while benign comment formatting
  around allowlisted imports and exports loads; entry
  replacement at load never executes; native spawn runs only
  the pinned `.exe` through the host and refuses a replaced
  native file. No Windows or live claim follows.

## Alternatives considered

- `vm.SourceTextModule` with a refusing linker: needs
  `--experimental-vm-modules`, which the daemon is not started
  with; adding a runtime flag to every launch to load one
  artifact was rejected.
- Worker thread with the Node permission model: permission
  flags are not accepted in worker `execArgv`, and moving the
  adapter across a worker boundary would redesign the
  suspended-child handle/stdio contract.
- Keeping multi-file JS trees and intercepting resolution
  (custom loaders/hooks): loader hooks need process flags or
  a separate loader thread and still leave hash-then-load
  replacement windows per dependency. A single self-contained
  entry removes the class instead of policing it.
- Refusing native files entirely: a pure-JS entry cannot do
  suspended create / Job Object assignment, so the format
  would make a real qualified adapter impossible. Pinned
  native files behind the host API keep that path open with
  the closure explicit.
