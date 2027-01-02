# @kanso-relay/local-daemon — sidecar journal slice

Local sidecar slice of the KANSO Relay Local Node Daemon, implementing the
2026-12-29 sidecar journal specification (one recipient, one explicitly
configured Codex home, one thread, one route). This package is a library
slice only: it is not wired into a running daemon, not deployed, and does
not enable any active delivery path.

## What is implemented

- **Append-only fsync journal** (`src/journal.ts`, `src/journal-record.ts`):
  framed records (magic + length + canonical JSON + SHA-256 trailer) with a
  hash chain and monotonic `seq`; every append fsyncs the segment file and
  durably advances the continuity anchor before returning, segment creation
  and snapshot replacement fsync the directory. A torn tail seals the old
  segment (history is never truncated), opens a new segment and records
  `recovery_hold`; a sealed torn segment followed by its `recovery_hold`
  segment reopens cleanly. Mid-journal corruption, seq gaps, segment gaps
  and hash-chain breaks fail closed with `journal_integrity_failed`.
  Snapshot is a derived cache validated against the journal tail, never a
  source of truth. Byte/unsettled caps refuse new intents without deleting
  unsettled or `in_doubt` records. Message payload is never journaled —
  only its digest and the attempt binding.
- **Continuity anchor** (`src/continuity-anchor.ts`, `src/journal-open.ts`,
  `src/journal-scan.ts`): the first journal record is a genesis record
  carrying a random `journalId`. The anchor — `journalId`, registration,
  last `seq`/`hash`, checksummed — lives at a required caller-configured
  path **outside** the journal directory in an owner-only state directory,
  and is rewritten atomically after every append. Normal open never
  creates anything: a missing journal directory, missing anchor,
  missing/empty segment, truncated journal or replaced journal (identity
  or hash mismatch against the anchor) all fail closed instead of being
  treated as a fresh empty journal. Only explicit provisioning
  (`provisionNewJournal: true`, provisioning path only — never startup or
  recovery) creates a journal+anchor pair, and even provisioning refuses
  to recreate a journal whose anchor survives or adopt a journal whose
  anchor is missing. An anchor behind the journal tail is the crash
  window between segment fsync and anchor rewrite and is caught up on
  open. Coordinated rollback/replacement of both journal and anchor is
  not locally detectable; admission and canonical confirmation therefore
  carry the anchor so the server can reject a regressed/divergent anchor
  and any `commandId` reuse. Pre-anchor journals from earlier slice
  builds are refused, not adopted (the slice was never deployed).
- **Single writer**: an `O_EXCL` lock file held for the process lifetime; a
  second instance is refused. On POSIX a crash leaves the lock behind,
  which fails closed until an operator confirms the old process is dead and
  removes it. The Windows binding must use an OS lock released on process
  death (LockFileEx) — see limitations.
- **Windows ACL/reparse fail-closed abstractions** (`src/platform.ts`): pure
  policy functions over inspector facts (protected DACL, owner-only grant,
  broad-SID rejection, reparse tag, hardlink count, ADS/reserved-name
  rejection, case-insensitive path comparison), unit-tested on Linux. The
  native Windows inspector is **not** implemented: without an injected
  binding every Windows inspection throws
  `windows_native_inspector_unavailable` instead of passing checks it cannot
  perform. POSIX gets a real inspector (lstat no-follow, owner-only mode).
- **Static registration** (`src/registration.ts`): exactly one
  recipient/home/thread/route, monotonic `registrationGeneration`, bare
  local references (no absolute paths), unknown fields rejected so
  credentials or account lists cannot be smuggled in; exact binding match
  before any inject. Canonical contract names: `providerKind`,
  `providerThreadRef`, and the two distinct home identities
  (`homeIdentityLocal` local-only, `accountHomeIdentity` server-safe).
  An attempt binds BOTH generations (`registrationGeneration` +
  `sessionGeneration`); local and server projections are separate
  (`src/projections.ts`) and server-bound requests never carry `homeRef`,
  `homeIdentityLocal` or `providerThreadRef`.
- **Pool lease port, contract C2/R6** (`src/pool-lease.ts`): asks Pool
  only about the configured home, with `registrationId`, both
  generations, `purpose` (`pre_intent`/`recheck`), expected ownership,
  lease scope and — on recheck — the expected `poolLeaseRef`/
  `fencingEpoch` persisted in the attempt journal from the intent on. An
  `ok` on home + expiry alone is never accepted: same-home wrong
  owner/scope/generation/recipient is `unknown`, superseded lease/fence
  is `stale`, both fail closed. No credential is read and no account is
  ever selected or rotated. The R6 lifecycle decision is pure:
  `session_processing` renews while the session is active regardless of
  attempt settled/ACK, and an `external_owned` lease is observe-only —
  the sidecar never renews or releases a lease it does not own.
- **Admission grant + pre-submit gate** (`src/admission.ts`,
  `src/preflight.ts`, `src/pre-submit-gate.ts`, `src/submit-permit.ts`):
  admission returns the exact grant (admissionId, server binding,
  `injectPermission` with expiry), retained in the journal — a grant is
  historical proof, not standing permission. Before `inject_started`
  the gate runs Pool recheck against the expected lease, local
  model/policy/process/thread/idle/integrity preflight, then a fresh
  current-permission recheck as the last awaited step, then synchronous
  expiry/freshness re-validation at gate exit, so invalidation or
  expiry during any await fails closed with zero submits and an
  aborted-before-effect canonical settlement. The submit route receives
  a one-shot `SubmitPermit` minted only from the durable
  `inject_started` record and bound to its seq/hash, the exact binding,
  admissionId and expected lease.
- **Thin router + canonical settlement** (`src/sidecar.ts`,
  `src/settlement.ts`, `src/sidecar-contract.ts`,
  `src/attempt-machine.ts`): the locked order
  Pool pre-intent → intent fsync → admission → pre-submit gate →
  `inject_started` fsync → exactly one submit →
  outcome fsync → server canonical confirmation → `canonical_confirmed`
  fsync → `settled` fsync → return disposition, and only then may the
  caller ACK. **Every** disposition (delivered, deferred,
  failed-before-effect including admission denied, aborted-before-effect,
  reconciled-not-injected) passes the canonical gate; unknown confirmation
  leaves the attempt `canonical_pending`, blocking the lane, resumed by
  `resumeCanonical` re-confirming only — never by resubmit. Only a
  journaled `settled` closes an attempt. Ambiguous outcomes and submit
  exceptions become `in_doubt`, block the lane, and are never reinjected
  or ACKed. Mutating operations on one journal are serialized, and
  concurrent calls for the same `commandId` with the same binding coalesce
  onto one in-flight run (a different binding fails closed), so concurrent
  calls can never submit twice. Recovery classification implements the
  spec §8.2 table as a pure function; a missing local attempt is
  `not_started` only with registered journal continuity plus an
  authoritative server outstanding=none — unknown anything holds. Held
  attempts exit only via
  exact-receipt reconcile or a proven not-injected classification
  confirmed by the server, still through the canonical gate.
- **Redacted health** (`src/health.ts`): readiness reason codes and counts
  only (including canonical-pending count) — no thread id, payload digest,
  path, recipient or command id.
- **Durability contract v1 / Windows plan** (`src/durability*.ts`,
  `WINDOWS-DURABILITY.md`, activation packet §4D + R4): a
  `DurabilityBinding` seam (handle-based path inspector with
  identity/reparse tag/hardlink count/DACL owner SID/ADS, single-writer
  lock, append+flush, anchor publication, atomic protected provisioning)
  with an exact native Windows implementation plan as data
  (`WINDOWS_NATIVE_PLAN`: CreateFileW OPEN_REPARSE_POINT,
  GetFileInformationByHandleEx, GetSecurityInfo, LockFileEx,
  FlushFileBuffers file flush, MoveFileExW write-through move +
  parent-directory flush). `REPLACEFILE_WRITE_THROUGH` is
  forbidden; namespace persistence is claimed only under the
  Gate 3 `namespaceQualified` pin for the exact machine scope, process-kill recovery is kept distinct from power-loss
  durability, unknown anchor publication is held across restart, and
  API/disk-full/sharing-violation errors keep the recorded intent
  (`classifyDurabilityError`, never a fresh submit). The crash/recovery
  table for every append/flush/publish step is data
  (`CRASH_RECOVERY_TABLE`) with a pure classifier
  (`classifyDurabilityRecovery`); anchor mismatch is held/refused.
  **No native Windows binding is linked** — Node's standard library has
  no LockFileEx/handle-inspection/DACL APIs and path-based tools would
  reintroduce TOCTOU — so on `win32` every operation fails closed with
  `native_unavailable` and **no Windows durability is claimed**; Linux
  mock-native tests prove logic only, Gate 3 qualification on real
  Windows/NTFS/storage is still required. POSIX keeps the reviewed
  behaviour behind the same seam (`src/durability-posix.ts`).
- **P6/P7 qualification evidence** (`src/evidence-common.ts`,
  `src/successor-binding.ts`, `src/windows-durability-evidence.ts`,
  plan v3 P6/P7): fail-closed validators for the evidence bundles the
  Windows/Codex side must hand back — Gate 0 successor binding with
  fresh own-resource verification and no predecessor (tk7) token,
  registration or lease inheritance, route `legacy` and daemon
  `disabled`; and Windows durability guard/lock/ordering/crash cases
  at every journal/admission/submit/evidence/ACK boundary, bound to
  the exact registration, build, config and native artifact digest.
  Power-loss stays `not_claimed` unless its scoped cases all pass.
  Validating a bundle runs no Windows/Codex action and authorises no
  exact-run or route change. Packet:
  `docs/testing/local-node-daemon-p6-p7-packet-2026-12-30.md`.
- **Operator surface contract** (`src/operator-surface.ts`): status /
  health reason codes, stop/disable semantics (stop new claims first,
  never kill mid-submit without a journal hold), held/in-doubt metadata
  (no payload/token/path/digest), reconcile only by exact receipt or
  server-confirmed proven-not-injected, and route rollback refused
  while admitted/in-doubt/canonical-pending attempts are unresolved.
  There is deliberately **no force-resend action** in the surface.

## Limitations / not in this slice

- No native Windows binding is linked (ACL read, reparse tag, LockFileEx,
  FlushFileBuffers file flush, anchor publication) and therefore **no
  Windows durability claim of any kind**: every durability operation on
  `win32` fails closed with `native_unavailable`, namespace persistence
  is unqualified, and Gate 3 native qualification on real
  Windows/NTFS/storage is still required before any active use.
  Process-kill tests are not power-loss proof. See
  `WINDOWS-DURABILITY.md` for the contract, crash table and Gate 3
  checklist. The durability seam is not yet wired into `Journal` open/
  append (composition decision at Gate 1 review); the journal's existing
  POSIX path and Windows fail-closed inspector are unchanged.
- Server admission/canonical-confirmation wire contract (open point O1),
  Pool API shape (O3), route choice (O4), retention horizon (O6), operator
  health/reconcile channel and manual disposition (O7), installer/ACL
  ownership including where the continuity anchor lives (O8) remain open;
  admission, submit route, canonical confirmer and Pool checker are
  injected interfaces. The server side of the anchor/commandId checks
  above is part of O1 and is not implemented here.
- No compaction/retention enforcement, no registration file watcher/reload
  loop, no daemon entrypoint, no Muse adapter change, no merge/deploy.

## Tests

```bash
pnpm --filter @kanso-relay/local-daemon test
```

Node's built-in test runner over `test/*.test.cjs` (journal durability,
continuity-anchor loss/replacement, torn/corrupt handling, recovery table,
registration/Pool C2/R6 policy, pre-submit gate invalidation/expiry,
Windows policy, sidecar canonical ordering,
concurrent-call idempotency, `in_doubt` behaviour, durability contract
(mock native inspector: ACL/reparse/hardlink/ADS/lock/anchor-mismatch
fail-closed, error + recovery classification, POSIX binding on a real
tmpdir) and the operator surface).
