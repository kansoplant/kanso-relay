// POSIX durability binding: the already reviewed behaviour, behind
// the same contract v1 seam as Windows.
//
// Semantics preserved exactly from the journal slice: lstat
// no-follow inspection with owner-only mode bits, O_EXCL writer
// lock held for the process lifetime, append + fsync of the
// segment, anchor publish as tmp (wx, 0600) + fsync + rename +
// directory fsync, provisioning modes 0700/0600 set at creation.
//
// Honest limits, unchanged: a POSIX crash leaves the O_EXCL lock
// file behind (it is NOT OS-released like LockFileEx), failing
// closed until an operator confirms the old process is dead.
// fsync scope is the local filesystem/storage honouring flush
// ordering; that is `posix_fsync_scoped`, not an absolute
// power-loss proof for arbitrary storage.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  AclPolicy, PosixPathInspector, fsyncDirectory, guardPath,
} from './platform';
import { SidecarError, failClosed } from './types';
import {
  AnchorPublicationResult, AppendHandle, DurabilityBinding,
  DurabilityCapabilities, NativePathFacts, SingleWriterLock,
  classifyDurabilityError,
} from './durability-contract';

export class PosixDurabilityBinding implements DurabilityBinding {
  readonly platform = 'posix' as const;
  private readonly inspector = new PosixPathInspector();

  capabilities(): DurabilityCapabilities {
    return {
      platform: 'posix',
      nativeAvailable: true,
      handleBasedInspector: false, // lstat no-follow; no handle facts
      osReleasedSingleWriterLock: false, // O_EXCL file, operator-cleared
      appendFlush: true,
      anchorPublication: true,
      atomicProtectedCreation: true, // mode set at mkdir/open creation
      processKillRecovery: true,
      powerLossDurability: 'posix_fsync_scoped',
      namespacePersistence: 'directory_fsync',
      guaranteeScope:
        'POSIX local filesystem: file fsync + directory fsync, ' +
        'scoped to storage honouring flush ordering',
    };
  }

  inspectPath(
    targetPath: string,
    expected: 'file' | 'directory',
  ): NativePathFacts {
    const facts = guardPath(
      this.inspector, targetPath, expected, { platform: 'posix' },
    );
    return { ...facts, alternateDataStreams: [], finalPath: null };
  }

  acquireSingleWriterLock(lockPath: string): SingleWriterLock {
    let fd: number;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch {
      failClosed(
        'single_writer_lock_held',
        'another sidecar writer holds this registration',
      );
    }
    try {
      fs.writeSync(fd!, `${process.pid}\n`);
      fs.fsyncSync(fd!);
    } catch (error) {
      try { fs.closeSync(fd!); } catch { /* already closed */ }
      try { fs.unlinkSync(lockPath); } catch { /* best effort */ }
      throw error;
    }
    let released = false;
    return {
      mechanism: 'posix_o_excl',
      release(): void {
        if (released) return;
        released = true;
        try { fs.closeSync(fd!); } catch { /* already closed */ }
        try { fs.unlinkSync(lockPath); } catch { /* gone */ }
      },
    };
  }

  openAppend(segmentPath: string): AppendHandle {
    this.inspectPath(segmentPath, 'file');
    const fd = fs.openSync(segmentPath, 'a', 0o600);
    let closed = false;
    return {
      appendAndFlush(bytes: Buffer): void {
        if (closed) failClosed('journal_closed', 'append handle is closed');
        try {
          fs.writeSync(fd, bytes);
          fs.fsyncSync(fd);
        } catch (error) {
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
        try { fs.closeSync(fd); } catch { /* already closed */ }
      },
    };
  }

  publishAnchor(
    anchorPath: string,
    bytes: Buffer,
    expectedParentIdentity: string,
  ): AnchorPublicationResult {
    const parent = path.dirname(anchorPath);
    const parentFacts = this.inspectPath(parent, 'directory');
    if (parentFacts.identity !== expectedParentIdentity) {
      failClosed(
        'journal_continuity_anchor_invalid',
        'continuity anchor parent directory identity changed',
      );
    }
    const tmpPath = path.join(
      parent, `.continuity-anchor-${randomBytes(8).toString('hex')}.tmp`,
    );
    let renameIssued = false;
    try {
      const tmpFd = fs.openSync(tmpPath, 'wx', 0o600);
      try {
        fs.writeSync(tmpFd, bytes);
        fs.fsyncSync(tmpFd);
      } finally {
        fs.closeSync(tmpFd);
      }
      renameIssued = true;
      fs.renameSync(tmpPath, anchorPath);
      fsyncDirectory(parent);
    } catch (error) {
      try { fs.unlinkSync(tmpPath); } catch { /* already renamed/gone */ }
      if (error instanceof SidecarError) throw error;
      if (renameIssued) {
        failClosed(
          'unknown_publication_held',
          'anchor publication outcome is unknown; held for reconcile',
        );
      }
      const verdict = classifyDurabilityError(error);
      throw new SidecarError(
        verdict.kind,
        'anchor publication failed before the rename; intent held',
      );
    }
    return { state: 'published_verified', namespacePersistenceClaimed: true };
  }

  provisionProtectedPath(
    targetPath: string,
    kind: 'file' | 'directory',
    policy: AclPolicy | null,
  ): NativePathFacts {
    void policy; // POSIX has no SID policy; see below.
    // Mode is set at creation (0700/0600), never broad-then-tighten.
    // POSIX has no SID policy; the owner is the running user and
    // guardPath verifies owner-only mode bits afterwards.
    if (kind === 'directory') {
      fs.mkdirSync(targetPath, { mode: 0o700 });
    } else {
      const fd = fs.openSync(targetPath, 'wx', 0o600);
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    fsyncDirectory(path.dirname(targetPath));
    return this.inspectPath(targetPath, kind);
  }
}
