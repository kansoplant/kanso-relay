// Windows durability binding (contract freeze v1, packet R4).
//
// There is deliberately NO FFI-free Windows implementation here:
// Node's standard library exposes none of LockFileEx,
// GetFileInformationByHandleEx, GetSecurityInfo, reparse tags or
// ADS enumeration, and path-based tools (icacls, PowerShell) would
// reintroduce TOCTOU between check and use. Pretending otherwise
// would manufacture a durability claim that was never qualified.
//
// What exists is the protocol logic over a narrow native-primitive
// seam (`NativeWindowsPrimitives`, the exact surface a future N-API
// addon must implement handle-by-handle; see WINDOWS_NATIVE_PLAN).
// With no native binding injected -- the only production state in
// this slice -- every operation fails closed with
// `native_unavailable`. Tests inject a mock primitive set on Linux
// to prove the policy/protocol logic; that proves logic only, never
// Windows durability. Power-loss durability stays `not_claimed`
// even with primitives present, until Gate 3 qualification on real
// Windows/NTFS/storage.

// path.win32 explicitly: Windows path logic must not depend on the
// host running the code (tests run on Linux, daemon on Windows).
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  AclPolicy, evaluatePathFacts, evaluateWindowsAcl,
  validateWindowsComponent,
} from './platform';
import { SidecarError, failClosed } from './types';
import {
  AnchorPublicationResult, AppendHandle, DurabilityBinding,
  DurabilityCapabilities, NativePathFacts, SingleWriterLock,
  classifyDurabilityError, nativeUnavailable,
} from './durability-contract';

/**
 * The native surface to link at Gate 3. Each method maps to the
 * Win32 calls in WINDOWS_NATIVE_PLAN and must be handle-based:
 * inspect the object that was opened, never re-resolve the path.
 * Errors are thrown with a numeric Win32 `errno`/code so
 * classifyDurabilityError can map them.
 */
export interface NativeWindowsPrimitives {
  /** CreateFileW(OPEN_REPARSE_POINT) + handle facts + DACL + ADS. */
  inspectByHandle(targetPath: string): NativePathFacts;
  /** CreateFileW(share=0) + LockFileEx(EXCLUSIVE|FAIL_IMMEDIATELY). */
  lockFileEx(lockPath: string): { release(): void };
  /** CreateFileW(WRITE_THROUGH) append handle; flush=FlushFileBuffers. */
  openAppendWriteThrough(segmentPath: string): {
    writeAll(bytes: Buffer): void;
    flushFileBuffers(): void;
    close(): void;
  };
  /**
   * CreateFileW/CreateDirectoryW CREATE_NEW with a protected
   * owner-only DACL in SECURITY_ATTRIBUTES (atomic at creation).
   */
  createProtected(
    targetPath: string,
    kind: 'file' | 'directory',
    policy: AclPolicy,
  ): void;
  /** Write tmp anchor bytes to a CREATE_NEW protected tmp file. */
  writeAnchorTmp(tmpPath: string, bytes: Buffer, policy: AclPolicy): void;
  /** FlushFileBuffers on the tmp anchor handle (file flush only). */
  flushAnchorTmp(tmpPath: string): void;
  /**
   * MoveFileExW(MOVEFILE_REPLACE_EXISTING |
   * MOVEFILE_WRITE_THROUGH) + FlushFileBuffers on the parent
   * directory handle. Once issued, an error means the outcome
   * is unknown.
   */
  moveReplace(tmpPath: string, finalPath: string): void;
  /** Read anchor bytes back through a guarded handle for verify. */
  readAnchor(finalPath: string): Buffer;
  removeTmp(tmpPath: string): void;
}

export class WindowsDurabilityBinding implements DurabilityBinding {
  readonly platform = 'windows' as const;

  constructor(
    private readonly native: NativeWindowsPrimitives | null = null,
    private readonly aclPolicy: AclPolicy | null = null,
    // Gate 3 namespace qualification for the exact machine
    // scope (Windows build + NTFS volume + storage), recorded
    // by the operator pin only after qualification evidence
    // passes. Default false: linked mechanics alone never
    // claim namespace persistence.
    private readonly namespaceQualified: boolean = false,
  ) {}

  capabilities(): DurabilityCapabilities {
    const linked = this.native !== null;
    return {
      platform: 'windows',
      nativeAvailable: linked,
      handleBasedInspector: linked,
      osReleasedSingleWriterLock: linked,
      appendFlush: linked,
      anchorPublication: linked,
      atomicProtectedCreation: linked,
      processKillRecovery: linked,
      // Power-loss is never upgraded by code alone. Namespace
      // persistence is claimed only when the write-through
      // move + parent-directory flush mechanism has passed
      // Gate 3 on this exact machine scope (operator pin).
      powerLossDurability: 'not_claimed',
      namespacePersistence: linked && this.namespaceQualified
        ? 'qualified' : 'unqualified',
      guaranteeScope: linked && this.namespaceQualified
        ? 'Windows namespace persistence qualified at Gate 3 for ' +
          'this machine scope (write-through move + parent flush); ' +
          'power-loss durability still not claimed'
        : linked
        ? 'Windows primitives linked but unqualified: process-kill ' +
          'recovery logic only; no power-loss or namespace claim'
        : 'no native Windows binding linked: fail-closed ' +
          'native_unavailable, no durability claim of any kind',
    };
  }

  private requireNative(operation: string): NativeWindowsPrimitives {
    if (!this.native) nativeUnavailable(operation);
    return this.native as NativeWindowsPrimitives;
  }

  private requirePolicy(): AclPolicy {
    if (!this.aclPolicy) {
      failClosed('acl_policy_missing', 'Windows ACL policy required');
    }
    return this.aclPolicy as AclPolicy;
  }

  inspectPath(
    targetPath: string,
    expected: 'file' | 'directory',
  ): NativePathFacts {
    const native = this.requireNative('path inspection');
    for (const component of targetPath.split(/[\\/]+/).filter(Boolean)) {
      if (/^[a-zA-Z]:$/.test(component)) continue; // drive letter
      const bad = validateWindowsComponent(component);
      if (bad) failClosed(bad, `unsafe Windows path component: ${component}`);
    }
    const facts = native.inspectByHandle(targetPath);
    const pathProblem = evaluatePathFacts(facts, expected);
    if (pathProblem) failClosed(pathProblem, 'path check failed');
    if (!facts.identity) {
      failClosed('path_identity_unavailable', 'handle identity missing');
    }
    if (facts.alternateDataStreams.length > 0) {
      failClosed(
        'alternate_data_stream',
        'file carries an alternate data stream; refusing to trust it',
      );
    }
    const aclProblem = evaluateWindowsAcl(facts.acl, this.requirePolicy());
    if (aclProblem) failClosed(aclProblem, 'ACL check failed');
    return facts;
  }

  acquireSingleWriterLock(lockPath: string): SingleWriterLock {
    const native = this.requireNative('single-writer lock');
    let held: { release(): void };
    try {
      held = native.lockFileEx(lockPath);
    } catch (error) {
      const verdict = classifyDurabilityError(error);
      if (verdict.kind === 'lock_held' || verdict.kind === 'sharing_violation') {
        failClosed(
          'single_writer_lock_held',
          'another sidecar writer holds this registration',
        );
      }
      throw error;
    }
    let released = false;
    return {
      mechanism: 'lockfileex',
      release(): void {
        if (released) return;
        released = true;
        held.release();
      },
    };
  }

  openAppend(segmentPath: string): AppendHandle {
    const native = this.requireNative('journal append');
    // Guard before opening for append: a reparse/hardlink/ADS/ACL
    // breach must refuse before any byte is written.
    this.inspectPath(segmentPath, 'file');
    const handle = native.openAppendWriteThrough(segmentPath);
    let closed = false;
    return {
      appendAndFlush(bytes: Buffer): void {
        if (closed) failClosed('journal_closed', 'append handle is closed');
        try {
          handle.writeAll(bytes);
          handle.flushFileBuffers();
        } catch (error) {
          // Disk-full / sharing violation / IO error: the frame may
          // or may not be durable; recorded intent is held and the
          // caller must not proceed to a side effect or fresh submit.
          const verdict = classifyDurabilityError(error);
          throw new SidecarError(
            verdict.kind,
            'journal append/flush failed; recorded intent is held',
          );
        }
      },
      close(): void {
        if (closed) return;
        closed = true;
        handle.close();
      },
    };
  }

  publishAnchor(
    anchorPath: string,
    bytes: Buffer,
    expectedParentIdentity: string,
  ): AnchorPublicationResult {
    const native = this.requireNative('anchor publication');
    const policy = this.requirePolicy();
    const parent = path.win32.dirname(anchorPath);
    const parentFacts = this.inspectPath(parent, 'directory');
    if (parentFacts.identity !== expectedParentIdentity) {
      failClosed(
        'journal_continuity_anchor_invalid',
        'continuity anchor parent directory identity changed',
      );
    }
    const tmpPath = path.win32.join(
      parent, `.continuity-anchor-${randomBytes(8).toString('hex')}.tmp`,
    );
    let moveIssued = false;
    try {
      native.writeAnchorTmp(tmpPath, bytes, policy);
      native.flushAnchorTmp(tmpPath);
      // From here the outcome can become unknown: the move may land
      // even if the call reports an error or the process dies.
      moveIssued = true;
      native.moveReplace(tmpPath, anchorPath);
      const published = native.readAnchor(anchorPath);
      this.inspectPath(anchorPath, 'file');
      if (!published.equals(bytes)) {
        failClosed(
          'unknown_publication_held',
          'published anchor does not match the intended bytes; held',
        );
      }
    } catch (error) {
      try { native.removeTmp(tmpPath); } catch { /* already moved/gone */ }
      if (error instanceof SidecarError) throw error;
      if (moveIssued) {
        // Unknown publication: held across restart, reconciled
        // against journal prefix + server continuity. Never success,
        // never a fresh submit.
        failClosed(
          'unknown_publication_held',
          'anchor publication outcome is unknown; held for reconcile',
        );
      }
      const verdict = classifyDurabilityError(error);
      throw new SidecarError(
        verdict.kind,
        'anchor publication failed before the move; intent held',
      );
    }
    return {
      state: 'published_verified',
      // Claimed only under the Gate 3 namespace pin; the
      // write-through move + parent flush mechanism alone
      // does not upgrade the claim.
      namespacePersistenceClaimed: this.namespaceQualified,
    };
  }

  provisionProtectedPath(
    targetPath: string,
    kind: 'file' | 'directory',
    policy: AclPolicy | null,
  ): NativePathFacts {
    const native = this.requireNative('protected provisioning');
    const effective = policy ?? this.requirePolicy();
    // Atomic: the protected owner-only DACL is set by
    // SECURITY_ATTRIBUTES at CREATE_NEW, then verified by handle.
    // If verification fails we refuse; we never tighten in place.
    native.createProtected(targetPath, kind, effective);
    return this.inspectPath(targetPath, kind);
  }
}
