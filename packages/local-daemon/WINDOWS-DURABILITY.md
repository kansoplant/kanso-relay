# Windows durability — contract freeze v1 (activation packet R4)

Workstream D of the Local Node Daemon activation packet
(2026-12-29, §4D + R4). This document is the operator/review
contract for journal durability on Windows. Code:
`src/durability-contract.ts`, `src/durability-windows.ts`,
`src/durability-posix.ts`, `src/durability-recovery.ts`,
`src/durability.ts`, `src/operator-surface.ts`.

## Status, stated plainly

- **No native Windows binding is linked.** On `win32` every
  durability operation fails closed with `native_unavailable`.
  There is no config flag that turns Windows durability on from
  JavaScript.
- **No Windows durability is claimed.** Not process-kill, not
  power-loss, not namespace persistence. Linux tests with a mock
  native primitive set prove policy/protocol logic only.
- **Gate 3 (native Windows qualification) has not run.** It needs
  a real Windows machine, NTFS volume and the exact storage the
  daemon will run on.
- POSIX behaviour is unchanged from the reviewed journal slice:
  lstat no-follow, owner-only modes, append + fsync, anchor
  tmp + fsync + rename + directory fsync, O_EXCL writer lock.

## Why there is no FFI-free Windows implementation

Node's standard library exposes none of `LockFileEx`,
`GetFileInformationByHandleEx`, `GetSecurityInfo`, reparse tags or
alternate-data-stream enumeration, and its `fs` rename/lock
semantics on Windows are not the handle-based guarantees the
journal needs. Shelling out to `icacls`/PowerShell would be
path-based: the object checked and the object later opened can
differ (TOCTOU), which is exactly what handle-based inspection
exists to prevent. The honest options are a native addon (N-API)
or an equivalent handle-based helper process; either must
implement `NativeWindowsPrimitives` in
`src/durability-windows.ts` and then pass Gate 3. Until then,
fail-closed is the implementation.

## Contract freeze v1 (R4) rules

1. `REPLACEFILE_WRITE_THROUGH` is never used; Microsoft documents
   it as unsupported.
2. Namespace persistence has its own mechanism, separate from
   the file flush: publication is `MoveFileExW` with
   `MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH`, and
   every namespace change (protected creation, replace,
   deletion) is followed by `FlushFileBuffers` on the parent
   directory handle (opened no-follow, plain-directory verified
   on the handle). A volume flush needs admin rights; the
   daemon never runs as admin permanently, so that route stays
   closed. The mechanism is **claimed** only after Gate 3
   qualification on the exact Windows/NTFS/storage scope,
   recorded as the `namespaceQualified` helper pin; until then
   it is reported `unqualified`, never inferred from POSIX
   fsync or from the mechanism alone. A parent-flush failure
   after a mutation is an unknown outcome
   (`provenNotSubmitted: false`), held for re-inspection —
   never reported as durable success or proof of non-submission.
3. **Process-kill recovery ≠ power-loss durability.** Process-kill:
   OS/filesystem/storage survive, only the daemon dies.
   Power-loss additionally requires OS, filesystem and storage to
   honour flush ordering. Every guarantee states its scope:
   OS + filesystem + storage.
4. **Unknown publication is held across restart.** If the anchor
   publish call was issued but its outcome is unknown, the attempt
   is held and reconciled against journal prefix + server
   continuity. It is never treated as success and never retried
   as a fresh submit.
5. **Fail-closed guards:** missing native inspector, ACL breach,
   reparse point (symlink/junction/mount), hardlink count ≠ 1,
   alternate data stream, reserved device name, identity change
   between open and use — all refuse before any byte is written.
6. **Single writer** is `LockFileEx`
   (`LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY`) on a
   handle held for the process lifetime, released by the OS when
   the process dies. A second process refuses with
   `single_writer_lock_held`. No stale lock file is ever deleted
   by hand on the Windows path. (POSIX keeps the reviewed O_EXCL
   lock file, which a crash does leave behind for an operator to
   clear after confirming the old process is dead — a stated
   POSIX/Windows difference, not a silent one.)
7. **Protected owner-only DACL, created atomically.** State,
   journal and anchor paths are created with
   `SECURITY_ATTRIBUTES` carrying a protected (`SE_DACL_PROTECTED`)
   owner-only DACL at `CREATE_NEW` time, then verified by handle.
   Never create broad and tighten afterwards; if verification
   fails, provisioning refuses. SYSTEM is allowed only if the
   installer policy says so explicitly (`AclPolicy.allowSystem`,
   default false).
8. **Identity of the account matters.** The DACL owner SID must
   be the SID of the registered user/service account the daemon
   runs as. An installer/service SID change is a provisioning
   event: re-provision and re-verify; the daemon must not silently
   adopt paths owned by another SID. Provisioning (possibly
   elevated) is separate from runtime (never admin).
9. **Layout:** state, journal and anchor directories are separate;
   the anchor lives outside the journal directory; config, journal
   and anchor never live inside the project repo.
10. **Errors keep recorded intent.** API error, disk-full
    (`ERROR_DISK_FULL`/`ENOSPC`), sharing violation
    (`ERROR_SHARING_VIOLATION`, e.g. antivirus holding the file),
    access denied: the journaled intent stays recorded and held,
    new intents may be refused, and no error ever authorises a
    fresh submit of the same command. Bounded retry applies to
    opening files, never to submitting.

## Native implementation plan (exact APIs)

Mirrored as data in `WINDOWS_NATIVE_PLAN`
(`src/durability-contract.ts`) so code, doc and Gate 3 checklist
cannot drift.

| Purpose | API | Flags / notes |
|---|---|---|
| Open without following reparse points | `CreateFileW` | `FILE_FLAG_OPEN_REPARSE_POINT`; segment append adds `FILE_FLAG_WRITE_THROUGH`; share mode `FILE_SHARE_READ` for the segment, `0` for the lock file |
| Identity / reparse tag / hardlink count / ADS | `GetFileInformationByHandleEx`, `FindFirstStreamW` | `FileIdInfo` (volume serial + 128-bit file id), `FileAttributeTagInfo` (reparse tag must be 0), `FileStandardInfo` (`NumberOfLinks` must be 1); stream list exactly `[::$DATA]` |
| DACL + owner SID from the handle | `GetSecurityInfo` | `SE_FILE_OBJECT`, owner + DACL; protected DACL, owner-only per `AclPolicy` |
| Final-path identity recheck | `GetFinalPathNameByHandleW` | `VOLUME_NAME_GUID`; case-insensitive compare so a swapped parent cannot redirect a write; no-reparse traversal + identity recheck before append/publish |
| Single writer | `LockFileEx` | exclusive + fail-immediately, held for process lifetime |
| Append + flush | `WriteFile` + `FlushFileBuffers` | whole frame, then file flush before returning; proves file flush only |
| Atomic protected creation | `CreateFileW`/`CreateDirectoryW` + `SECURITY_ATTRIBUTES` | `CREATE_NEW`, protected owner-only DACL, verify by handle after |
| Anchor publication | tmp `CreateFileW(CREATE_NEW)` + `WriteFile` + `FlushFileBuffers` + `MoveFileExW` + parent `FlushFileBuffers` | `MOVEFILE_REPLACE_EXISTING \| MOVEFILE_WRITE_THROUGH`; parent directory opened no-follow and flushed; reopen by handle, verify identity + checksum; namespace claimed only under the Gate 3 `namespaceQualified` pin |

### Anchor publication: namespace mechanism

Publication removes the unqualified rename from the claimable
path by flushing the name binding itself: tmp file flush,
write-through move, parent-directory flush, read-back verify.
Protected creation and deletion flush their parent the same
way, so registry/config/catalog commits, lock/recovery-slot
claims and quarantine receipts all ride the one mechanism
through the path guard. Gate 3 must still prove it on the
target NTFS/storage (including that
`REPLACE_EXISTING | WRITE_THROUGH` is accepted there and that
the directory handle access mask is granted to the daemon
account); only then is `namespaceQualified` pinned true for
that machine. A two-slot anchor remains a possible future
format change, not a prerequisite for qualification.

## Crash / recovery table

Normative copy: `CRASH_RECOVERY_TABLE` in
`src/durability-recovery.ts`, pinned by tests. Classification is
implemented by `classifyDurabilityRecovery`; in **every** row the
recorded intent is kept and a fresh submit is forbidden.

| Step | Crash window | Observable on restart | Classification | Guarantee scope | Next action |
|---|---|---|---|---|---|
| before_append | before frame write issued | tail + anchor unchanged | not_recorded | process-kill | only with registered server continuity + authoritative outstanding=none; else hold |
| append_write_partial | during frame write | torn tail after last valid record | recorded_intent_held | process-kill | seal segment, `recovery_hold`, classify from last valid record; never truncate |
| append_written_not_flushed | written, flush incomplete | frame present/torn/absent; anchor at prior tail | recorded_intent_held | process-kill visible; power-loss may vanish — the gated side effect must not have happened | caller had not proceeded; reconcile journal + server |
| append_flushed_anchor_not_published | segment flushed, publish not issued | anchor = strict journal prefix | recorded_intent_held | POSIX fsync scope; Windows file-flush only | catch anchor up to tail on open |
| anchor_tmp_written_not_flushed | tmp written, tmp flush incomplete | old anchor intact, stray tmp | recorded_intent_held | process-kill | ignore tmp, republish from journal tail |
| anchor_tmp_flushed_not_published | tmp flushed, move not issued | old anchor (prefix), tmp complete | recorded_intent_held | POSIX fsync; Windows namespace only under Gate 3 pin | republish; tmp is not truth |
| anchor_publish_issued_outcome_unknown | move issued, result unknown | anchor old/new/unreadable | **unknown_publication_held** | held across restart, both models | reconcile vs journal prefix + server continuity; prefix → catch up, tail → proceed, else refused |
| anchor_published_not_verified | move returned, verify incomplete | anchor at tail, checksum valid | recorded_intent_held | POSIX fsync; Windows namespace only under Gate 3 pin | verify identity + checksum on open |
| anchor_verified | append+flush+publish+verify returned | anchor = journal tail | durable_recorded | POSIX fsync scope; Windows file-flush only, no power-loss claim | caller may take next side-effect step |
| disk_full | `ERROR_DISK_FULL`/`ENOSPC` at write/flush | prior anchor intact; frame absent/torn | recorded_intent_held | process-kill | keep intent, refuse new intents, operator frees space, resume recorded intent |
| sharing_violation | `ERROR_SHARING_VIOLATION` (incl. antivirus) | files unchanged | recorded_intent_held | process-kill | fail closed; bounded retry of open only; escalate if persistent |
| acl/reparse/hardlink/ADS | guard breach at open/append | path facts violate policy | refused_integrity | fail-closed, both models | refuse; operator investigates; never repair in place or follow reparse |
| lock held | second process opens registration | LockFileEx/O_EXCL refusal | refused_integrity | process-kill | second process exits; OS releases Windows lock on holder death |
| anchor ahead of journal | records lost | anchor seq > journal records | refused_integrity | continuity breach | refuse open; server reconcile; never recreate as fresh |
| anchor divergent / wrong journal | journal replaced/diverged | journalId/hash mismatch | refused_integrity | continuity breach | refuse open; operator + server reconcile |
| journal missing, anchor present | journal dir gone | anchor without journal | refused_integrity | continuity breach | refuse provisioning-as-fresh |
| anchor missing, journal present | anchor gone | journal without proof | refused_integrity | continuity breach | refuse to adopt; server reconcile |

Residual limit, unchanged: coordinated rollback of **both**
journal and anchor to an earlier consistent pair is not locally
detectable; the server is the ultimate anchor (admission/canonical
carry journalId + seq + hash and must reject regression/divergence
and `commandId` reuse).

## Operator surface (minimum contract)

Code: `src/operator-surface.ts` (contract + pure builders; CLI /
service wiring belongs to the entrypoint workstream).

- **status / health:** state (`disabled`, `ready`, `held`,
  `in_doubt`, `canonical_pending`, `native_unavailable`), reason
  codes, open/held/in-doubt counts, oldest in-doubt age, and the
  durability capability block including its guarantee scope —
  never a bare "durable" boolean.
- **stop / disable:** stop claiming new work first; the current
  attempt finishes to a safe boundary or is journaled as a hold.
  Killing mid-submit without a journal hold is not an operator
  action (`planStop`).
- **held / in-doubt metadata:** commandId, last transition,
  disposition, reason code, age, lane-blocked flag. No payload,
  token, absolute path, home/thread reference or payload digest.
- **reconcile:** only by exact receipt or proven-not-injected
  confirmed by the server, still through the canonical gate.
  Operator assertion alone refuses
  (`operator_assertion_not_evidence`).
- **rollback route:** only after the daemon stopped claiming and
  no admitted / in_doubt / canonical-pending attempt is
  unresolved; blockers are listed by commandId. Expiry or lease
  release never proves non-submission.
- **No force-resend.** The action union
  (`OPERATOR_ACTIONS`) contains no force/resend/reinject action,
  and tests pin that.

## Evidence bundle (plan v3 P6/P7)

The Gate 3 run hands back a machine-checkable bundle, not prose:
`validateWindowsDurabilityEvidence`
(`src/windows-durability-evidence.ts`) requires the exact guard,
lock, ordering and crash-boundary case sets, bound to the successor
registration (Gate 0, `src/successor-binding.ts` — no tk7 token,
registration or lease inheritance), daemon build, config and native
artifact digest, synthetic data only. Power-loss remains
`not_claimed` unless the scoped power-loss cases all pass. Packet:
`docs/testing/local-node-daemon-p6-p7-packet-2026-12-30.md`.

## Gate 3 qualification checklist (Windows, real machine)

Not run yet. On the exact Windows build, NTFS volume, storage
device and service account intended for the daemon, with
synthetic nonce data only:

1. Native binding linked; `native_unavailable` no longer returned;
   capability block still reports power-loss `not_claimed` until
   this checklist passes and the claim is recorded with its scope.
2. ACL wrong (broad grant, unprotected DACL, wrong owner SID,
   foreign grant, SYSTEM without installer policy) → refuse.
3. Junction, symlink, mount point, hardlink > 1, ADS present,
   reserved name, long path → refuse before writing.
4. Two processes, one registration → second refuses; kill holder
   → OS releases `LockFileEx`, next process opens without manual
   lock deletion.
5. Kill process at every step of the crash table (append, flush,
   tmp write/flush, publish issued, published unverified) →
   restart classification matches the table row.
6. Machine restart, and power-loss simulation as far as feasible
   (VM hard power-off at minimum; storage write-cache behaviour
   recorded) → no record reported durable is lost **within the
   qualified scope**; anything outside that scope stays
   `not_claimed` in the capability block.
7. Disk full, sharing violation / antivirus lock, service account
   with a different SID than the DACL owner → recorded intent
   held, no fresh submit, operator-visible reason code.
8. Anchor replaced/truncated/ahead/divergent, journal replaced →
   refused, never adopted or recreated as fresh.
9. Daemon runs as the registered non-admin account throughout;
   provisioning elevation is separate and audited.

A safety case failing stops the gate; fix and rerun the affected
cases. Passing Gate 3 is required before any live canary
(Gate 4); this document and the Linux tests are Gate 1 material
only.
