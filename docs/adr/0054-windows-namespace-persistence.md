# ADR-0054 — Windows namespace persistence: write-through move + parent flush, claimed only under Gate 3 pin

Status: proposed for Codex review (2027-01-02, after PR #136
merged/deployed to trial; Owner approved Windows artifact
qualification). This ADR approves no merge, deploy, provisioning,
account login, shadow, real message or cutover by itself; each
stays separately approved, the daemon stays
`qualified=false`/`claimable=false`, and the legacy route stays
main until cutover.

## Context

After PR #135/#136 the daemon code is complete except Windows
qualification. One blocker was structural, not just unproven:
publication was tmp + `MoveFileExW(MOVEFILE_REPLACE_EXISTING)`
with no write-through and no parent-directory flush, the
binding hardcoded `namespacePersistence: "unqualified"`, and no
config input could ever change that — Gate 3 evidence had
nowhere to land, so the path guard could never become claimable
on Windows. The contract also conflated two flags:
`REPLACEFILE_WRITE_THROUGH` (ReplaceFile API, documented
unsupported) and `MOVEFILE_WRITE_THROUGH` (MoveFileExW,
documented: the move does not return until performed on disk).

## Decision

1. Mechanism: every namespace change in the native helper is
   flushed at the name binding itself.
   - Publish: tmp write + file flush + parent flush, then
     `MoveFileExW(MOVEFILE_REPLACE_EXISTING |
     MOVEFILE_WRITE_THROUGH)`, then `FlushFileBuffers` on the
     destination parent directory handle (and the source parent
     when different), then read-back verify.
   - Protected creation (file/directory): file flush where
     applicable, then parent-directory flush.
   - Deletion: parent-directory flush, including the
     already-missing cleanup path, so a prior unflushed
     delete/move cannot resurrect a name while cleanup claims
     clean absence.
   - The parent directory is opened no-follow
     (`FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS`)
     and must prove plain-directory on the handle before flush.
   - No `MOVEFILE_COPY_ALLOWED`: cross-volume publication fails
     instead of degrading to copy+delete.
2. Claim: mechanism alone claims nothing. A separate
   `namespaceQualified` helper pin (owned config, launcher
   config, provision setup spec; default false; true requires
   `qualified: true`) records Gate 3 qualification for the exact
   machine scope (Windows build + NTFS volume + storage). Only
   a digest-matched, describe-observed helper carrying that pin
   constructs a binding reporting
   `namespacePersistence: "qualified"`; the path guard then
   becomes claimable on Windows. Power-loss durability remains
   `not_claimed`.
3. Unknown outcomes: any failure after a mutation was issued
   (create/write/move/delete/parent flush) is reported
   `provenNotSubmitted: false` with an `outcome_unknown:`
   detail. Callers reconcile by re-inspection; blind retry is
   never authorised by the envelope.
4. All claimable-path state publishes through the one guard
   mechanism, including the quota-probe unresolved receipt and
   home lock, which previously used plain rename/O_EXCL on
   Windows.

## Consequences

- Gate 3 becomes a real qualification run: build the helper
  from this head, prove the mechanism on the target NTFS
  (flag acceptance, directory access mask for the daemon
  account, crash/power-loss cases), then pin
  `namespaceQualified: true` in the machine config packet. No
  further code change is needed to become claimable.
- Until that pin is set, behaviour is unchanged: unqualified,
  unclaimable, legacy main.
- Publication is slower (extra flushes); state publishes are
  small and infrequent, correctness wins.
- A two-slot anchor format change is not required for
  qualification; it remains a possible future optimisation.

## Alternatives considered

- Two-slot anchor only: removes the anchor rename but leaves
  registry/config/catalog/lock namespace changes unflushed;
  larger format change for a narrower result.
- Volume flush: needs admin; the daemon never runs as admin.
- Claiming from `helper.qualified` alone: that pin already
  gates mechanics/provisioning before Gate 3, so reusing it
  would silently claim namespace persistence on machines where
  it was never qualified. A separate pin keeps the claim
  explicit and machine-scoped.
