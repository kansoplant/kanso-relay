// Durability contract v1 (activation packet R4, contract freeze).
//
// This module freezes the seam between the journal and the operating
// system. It makes NO durability claim by itself:
//
// - REPLACEFILE_WRITE_THROUGH is never used (Microsoft documents it as
//   unsupported). Anchor publication must not rely on it.
// - FlushFileBuffers proves a file flush only. It does not prove
//   directory/namespace persistence, and a volume flush needs admin
//   rights the daemon must not hold. Namespace persistence is a
//   separate mechanism that has to be qualified on real Windows
//   (Gate 3); until then it is reported as unqualified, never assumed
//   from POSIX fsync behaviour.
// - Process-kill recovery (the OS and filesystem survive; only the
//   process dies) is a weaker property than power-loss durability
//   (OS, filesystem and storage must all honour flush ordering).
//   Every guarantee below states which of the two it covers, and on
//   which OS/filesystem/storage scope.
// - An unknown publication outcome (the publish call was issued but
//   its result is not known) is held across restart and reconciled
//   against journal + server continuity. It is never retried as a
//   fresh submit.
// - Missing native inspector, wrong ACL, reparse point, hardlink
//   count != 1 or an alternate data stream all fail closed.
// - Single writer is an OS lock (LockFileEx on Windows) released by
//   the OS when the process dies; no stale-lock file is deleted by
//   hand on the Windows path.
// - Protected owner-only DACLs are created atomically with the file
//   or directory, never created broad and tightened afterwards.
// - The daemon never runs as administrator permanently; provisioning
//   (which may need elevation) is separate from runtime.
//
// Node's standard library cannot implement the Windows side: it has
// no LockFileEx, no GetFileInformationByHandleEx, no security
// descriptor read/create, no reparse-tag or ADS enumeration, and
// shelling out to icacls/PowerShell is path-based (TOCTOU), not
// handle-based, so it is not an acceptable substitute. The Windows
// implementation therefore fails closed with `native_unavailable`
// until a native binding (N-API addon or equivalent handle-based
// helper) is linked and qualified at Gate 3. POSIX keeps the already
// reviewed behaviour (lstat no-follow, owner-only modes, fsync of
// file and containing directory, O_EXCL writer lock).

import { AclPolicy, PathFacts } from './platform';
import { SidecarError, failClosed } from './types';

export type DurabilityPlatform = 'posix' | 'windows';

/** Handle-based path facts; a superset of the platform inspector facts. */
export interface NativePathFacts extends PathFacts {
  /**
   * Alternate data stream names on the file, excluding the unnamed
   * `::$DATA` stream. Always empty on POSIX. Any entry fails closed:
   * a journal or anchor carrying a hidden stream is not the file the
   * journal thinks it is.
   */
  alternateDataStreams: string[];
  /**
   * Final path resolved from the open handle
   * (GetFinalPathNameByHandleW on Windows), local metadata only: it
   * may contain absolute paths and must never be logged or sent.
   * Null when the binding cannot resolve it.
   */
  finalPath: string | null;
}

/**
 * What a binding actually proves. `powerLossDurability` stays
 * `not_claimed` on Windows until Gate 3 qualification on the exact
 * OS/filesystem/storage scope; process-kill recovery alone never
 * upgrades it.
 */
export interface DurabilityCapabilities {
  platform: DurabilityPlatform;
  /** A real OS binding is linked (false => every operation refuses). */
  nativeAvailable: boolean;
  handleBasedInspector: boolean;
  /** OS lock released on process death (LockFileEx), vs a lock file. */
  osReleasedSingleWriterLock: boolean;
  appendFlush: boolean;
  anchorPublication: boolean;
  /** Protected owner-only DACL/mode set atomically at creation. */
  atomicProtectedCreation: boolean;
  processKillRecovery: boolean;
  powerLossDurability: 'not_claimed' | 'posix_fsync_scoped';
  namespacePersistence: 'directory_fsync' | 'qualified' | 'unqualified';
  /** Human-readable scope; never a bare "durable" claim. */
  guaranteeScope: string;
}

export interface SingleWriterLock {
  mechanism: 'lockfileex' | 'posix_o_excl';
  release(): void;
}

/**
 * Append handle for one journal segment. `appendAndFlush` returns
 * only after the bytes are written AND the file flush completed;
 * the caller must not take the next side-effect step before it
 * returns. On error the recorded intent is held (see
 * classifyDurabilityError): the frame may or may not be on disk.
 */
export interface AppendHandle {
  appendAndFlush(bytes: Buffer): void;
  close(): void;
}

export type AnchorPublicationState =
  | 'published_verified'
  | 'unknown_publication_held';

export interface AnchorPublicationResult {
  state: AnchorPublicationState;
  /**
   * True only where the publish mechanism flushes the name
   * binding itself (POSIX directory fsync; Windows write-through
   * move + parent-directory flush) AND that mechanism has been
   * qualified for the exact machine scope (Gate 3 pin on
   * Windows). Mechanism alone never upgrades the claim.
   */
  namespacePersistenceClaimed: boolean;
}

/**
 * The durability seam the journal composition root consumes. Every
 * method fails closed (throws SidecarError) rather than degrading:
 * there is no "best effort" mode.
 */
export interface DurabilityBinding {
  readonly platform: DurabilityPlatform;
  capabilities(): DurabilityCapabilities;
  /** Guarded, handle-based inspection; throws on any policy breach. */
  inspectPath(targetPath: string, expected: 'file' | 'directory'): NativePathFacts;
  /** Refuses (single_writer_lock_held) when another writer holds it. */
  acquireSingleWriterLock(lockPath: string): SingleWriterLock;
  openAppend(segmentPath: string): AppendHandle;
  /**
   * Publish anchor bytes at `anchorPath`. The parent directory
   * identity must still equal `expectedParentIdentity` (validated at
   * open) or publication refuses before touching anything. An error
   * after the publish step was issued surfaces as
   * `unknown_publication_held`, never as success and never as a
   * licence to submit afresh.
   */
  publishAnchor(
    anchorPath: string,
    bytes: Buffer,
    expectedParentIdentity: string,
  ): AnchorPublicationResult;
  /**
   * Provisioning only: create a directory/file whose protected
   * owner-only DACL (Windows) or mode (POSIX) is set atomically at
   * creation, then verify it by inspection. Refuses if it already
   * exists with anything else; never repairs permissions in place.
   */
  provisionProtectedPath(
    targetPath: string,
    kind: 'file' | 'directory',
    policy: AclPolicy | null,
  ): NativePathFacts;
}

export type DurabilityErrorKind =
  | 'native_unavailable'
  | 'acl_violation'
  | 'reparse_point'
  | 'hardlink_count'
  | 'alternate_data_stream'
  | 'lock_held'
  | 'disk_full'
  | 'sharing_violation'
  | 'access_denied'
  | 'anchor_mismatch'
  | 'unknown_publication'
  | 'io_error';

export interface DurabilityErrorVerdict {
  kind: DurabilityErrorKind;
  /**
   * The journaled intent (if any) stays recorded and held. An API
   * error, disk-full or sharing violation never erases intent and
   * never authorises a fresh submit of the same command.
   */
  keepRecordedIntent: true;
  mayFreshSubmit: false;
  /** True only where an operator fixing the cause may resume the
   *  recorded intent (e.g. freeing disk); still never a resubmit. */
  resumableAfterOperatorFix: boolean;
}

const WIN32_ERROR_KINDS: Record<number, DurabilityErrorKind> = {
  5: 'access_denied', // ERROR_ACCESS_DENIED
  32: 'sharing_violation', // ERROR_SHARING_VIOLATION
  33: 'lock_held', // ERROR_LOCK_VIOLATION
  39: 'disk_full', // ERROR_HANDLE_DISK_FULL
  112: 'disk_full', // ERROR_DISK_FULL
};

const POSIX_ERROR_KINDS: Record<string, DurabilityErrorKind> = {
  ENOSPC: 'disk_full',
  EDQUOT: 'disk_full',
  EACCES: 'access_denied',
  EPERM: 'access_denied',
  EBUSY: 'sharing_violation',
  EAGAIN: 'lock_held',
  EWOULDBLOCK: 'lock_held',
  EEXIST: 'lock_held',
};

/**
 * Classify a native/OS error (Win32 code, POSIX errno string, or an
 * already-coded SidecarError) into the recovery verdict. Unknown
 * errors are io_error and still keep the recorded intent.
 */
export function classifyDurabilityError(error: unknown): DurabilityErrorVerdict {
  let kind: DurabilityErrorKind = 'io_error';
  if (error instanceof SidecarError) {
    kind = kindFromReasonCode(error.code);
  } else if (typeof error === 'number') {
    kind = WIN32_ERROR_KINDS[error] ?? 'io_error';
  } else if (typeof error === 'string') {
    kind = POSIX_ERROR_KINDS[error] ?? 'io_error';
  } else if (error !== null && typeof error === 'object') {
    const e = error as { code?: unknown; errno?: unknown };
    if (typeof e.code === 'string') kind = POSIX_ERROR_KINDS[e.code] ?? 'io_error';
    else if (typeof e.errno === 'number') {
      kind = WIN32_ERROR_KINDS[Math.abs(e.errno)] ?? 'io_error';
    }
  }
  return {
    kind,
    keepRecordedIntent: true,
    mayFreshSubmit: false,
    resumableAfterOperatorFix:
      kind === 'disk_full' || kind === 'sharing_violation' ||
      kind === 'access_denied' || kind === 'lock_held',
  };
}

function kindFromReasonCode(code: string): DurabilityErrorKind {
  if (code === 'native_unavailable' ||
      code === 'windows_native_inspector_unavailable') {
    return 'native_unavailable';
  }
  if (code.startsWith('acl_')) return 'acl_violation';
  if (code === 'reparse_point') return 'reparse_point';
  if (code === 'hardlink_count') return 'hardlink_count';
  if (code === 'alternate_data_stream') return 'alternate_data_stream';
  if (code === 'single_writer_lock_held') return 'lock_held';
  if (code === 'unknown_publication_held') return 'unknown_publication';
  if (code.includes('anchor') || code.includes('continuity')) {
    return 'anchor_mismatch';
  }
  return 'io_error';
}

/** The one refusal every unlinked Windows operation must produce. */
export function nativeUnavailable(operation: string): never {
  failClosed(
    'native_unavailable',
    `Windows durability binding is not linked; refusing ${operation} ` +
      'instead of claiming durability that was never qualified',
  );
}

/**
 * Exact native Windows implementation plan, as data so docs, code
 * and the Gate 3 checklist cannot drift apart. This is a plan for
 * the binding to be linked later; nothing here runs today.
 */
export interface WindowsNativePlanStep {
  purpose: string;
  api: string;
  flags: string;
  failureReason: string;
}

export const WINDOWS_NATIVE_PLAN: readonly WindowsNativePlanStep[] = [
  {
    purpose: 'open journal/anchor/lock without following reparse points',
    api: 'CreateFileW',
    flags:
      'FILE_FLAG_OPEN_REPARSE_POINT; journal append adds ' +
      'FILE_FLAG_WRITE_THROUGH; share mode FILE_SHARE_READ for the ' +
      'segment, 0 (no sharing) for the lock file',
    failureReason: 'sharing_violation / access_denied, intent held',
  },
  {
    purpose: 'handle-based identity, reparse tag, hardlink count, ADS',
    api: 'GetFileInformationByHandleEx + FindFirstStreamW',
    flags:
      'FileIdInfo (volume serial + 128-bit file id), ' +
      'FileAttributeTagInfo (reparse tag), FileStandardInfo ' +
      '(NumberOfLinks); stream list must be exactly [::$DATA]',
    failureReason: 'reparse_point / hardlink_count / alternate_data_stream',
  },
  {
    purpose: 'DACL and owner SID from the handle, not the path',
    api: 'GetSecurityInfo',
    flags:
      'SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | ' +
      'DACL_SECURITY_INFORMATION; DACL must be protected ' +
      '(SE_DACL_PROTECTED) and owner-only per AclPolicy',
    failureReason: 'acl_* reason codes from evaluateWindowsAcl',
  },
  {
    purpose: 'final path identity recheck after open',
    api: 'GetFinalPathNameByHandleW',
    flags: 'VOLUME_NAME_GUID; compare case-insensitively with the ' +
      'expected path so a swapped parent cannot redirect the write',
    failureReason: 'anchor_mismatch / path identity changed, held',
  },
  {
    purpose: 'single writer, released by the OS on process death',
    api: 'LockFileEx',
    flags:
      'LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY on the ' +
      'lock handle held for the process lifetime; second process ' +
      'refuses, no stale lock file is ever deleted by hand',
    failureReason: 'single_writer_lock_held',
  },
  {
    purpose: 'append one frame and flush the file before returning',
    api: 'WriteFile + FlushFileBuffers',
    flags:
      'write the whole frame, then FlushFileBuffers(segment handle); ' +
      'this proves the file flush only, not namespace persistence',
    failureReason: 'disk_full / io_error, recorded intent held',
  },
  {
    purpose: 'create state/journal/anchor paths with atomic DACL',
    api: 'CreateFileW / CreateDirectoryW + SECURITY_ATTRIBUTES',
    flags:
      'CREATE_NEW with a protected owner-only DACL (owner SID from ' +
      'the registered service/user account, SYSTEM only if installer ' +
      'policy allows); verify by handle afterwards; never create ' +
      'broad and tighten later; daemon itself never runs as admin',
    failureReason: 'acl_* / access_denied, provisioning refuses',
  },
  {
    purpose: 'publish the continuity anchor',
    api: 'CreateFileW(tmp, CREATE_NEW) + WriteFile + FlushFileBuffers + MoveFileExW',
    flags:
      'tmp in the anchor directory with atomic protected DACL, ' +
      'flush tmp file, MoveFileExW(MOVEFILE_REPLACE_EXISTING | ' +
      'MOVEFILE_WRITE_THROUGH), FlushFileBuffers on the parent ' +
      'directory handle, then reopen by handle and verify ' +
      'identity + checksum; the same parent flush follows ' +
      'protected creation and deletion. The mechanism is only ' +
      'CLAIMED after Gate 3 qualification on the exact ' +
      'Windows/NTFS/storage scope, recorded as the ' +
      'namespaceQualified pin; REPLACEFILE_WRITE_THROUGH on ' +
      'the ReplaceFile API stays forbidden (unsupported)',
    failureReason: 'unknown_publication_held once the move was issued',
  },
] as const;

/** Mechanisms explicitly forbidden by contract freeze v1 (R4). */
export const FORBIDDEN_DURABILITY_MECHANISMS: readonly string[] = [
  'REPLACEFILE_WRITE_THROUGH (documented unsupported)',
  'claiming namespace persistence from mechanism alone, without ' +
    'Gate 3 qualification on the exact machine scope',
  'volume flush from the daemon (requires admin; daemon is not admin)',
  'path-based ACL tools (icacls/PowerShell) as the inspector (TOCTOU)',
  'deleting a stale lock file by hand on the Windows path',
  'creating a file broad and tightening its DACL afterwards',
  'assuming POSIX fsync directory semantics on NTFS',
] as const;
