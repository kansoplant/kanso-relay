// Continuity anchor: the journal's identity and tail, stored OUTSIDE the
// journal directory (J2).
//
// A journal cannot prove its own continuity from inside itself: if the
// whole directory is deleted or replaced with a fresh empty journal, an
// in-directory marker disappears or is replaced along with it. The
// anchor therefore lives at a caller-configured path outside the journal
// directory, in its own owner-only state directory. It records the
// journalId minted in the genesis record plus the last seq/hash, and is
// rewritten atomically (tmp + fsync + rename + directory fsync) after
// every journal append fsync, before the caller may take the next
// side-effect step.
//
// On open the anchor must match a prefix of the journal hash chain:
// anchor ahead of the journal means records were lost/truncated; a
// different journalId or a hash mismatch means the journal was replaced
// or diverged; anchor behind the journal is the crash window between
// segment fsync and anchor rewrite, and is caught up. Missing anchor,
// missing journal, empty segment and replaced journal all fail closed;
// only explicit provisioning creates a journal + anchor pair.
//
// Residual limit, stated plainly: coordinated rollback/replacement of
// BOTH journal and anchor to an earlier consistent pair is not
// detectable locally. The server is the ultimate anchor: admission and
// canonical confirmation carry this anchor (journalId + seq + hash),
// and the server must reject a regressed/divergent anchor and any
// commandId reuse for the registration.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { DurabilityBinding } from './durability-contract';
import { randomBytes } from 'node:crypto';
import { SidecarError, failClosed, isNonEmptyString } from './types';
import { canonicalJson, sha256Hex } from './journal-record';
import {
  GuardOptions, PathInspector, fsyncDirectory, guardPath,
} from './platform';

export interface ContinuityAnchor {
  v: 1;
  journalId: string;
  registrationId: string;
  lastSeq: number;
  lastHash: string;
}

const HASH_RE = /^[0-9a-f]{64}$/;

function anchorChecksum(anchor: ContinuityAnchor): string {
  return sha256Hex(canonicalJson(anchor));
}

/** The anchor must not live inside the journal it anchors. */
export function assertAnchorOutsideJournal(
  journalDir: string,
  anchorPath: string,
  platform: 'posix' | 'windows',
): void {
  const norm = (p: string): string => {
    const resolved = path.resolve(p);
    return platform === 'windows'
      ? resolved.replace(/\//g, '\\').toLowerCase()
      : resolved;
  };
  const dir = norm(journalDir);
  const anchor = norm(anchorPath);
  const sep = platform === 'windows' ? '\\' : path.sep;
  if (anchor === dir || anchor.startsWith(dir + sep)) {
    failClosed(
      'journal_anchor_inside_journal',
      'continuity anchor must be stored outside the journal directory',
    );
  }
}

/** Guard the anchor's parent directory; returns its identity. */
export function guardAnchorParent(
  anchorPath: string,
  inspector: PathInspector,
  guard: GuardOptions,
): string {
  const facts = guardPath(inspector, path.dirname(anchorPath), 'directory', guard);
  return facts.identity;
}

/**
 * Create the anchor parent directory during provisioning only, then
 * guard it. Returns the parent identity.
 */
export function ensureAnchorParent(
  anchorPath: string,
  inspector: PathInspector,
  guard: GuardOptions,
): string {
  const parent = path.dirname(anchorPath);
  if (!fs.existsSync(parent)) {
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    fsyncDirectory(path.dirname(parent));
  }
  return guardAnchorParent(anchorPath, inspector, guard);
}

/** Read and validate the anchor file. Any defect fails closed. */
export function readContinuityAnchor(
  anchorPath: string,
  inspector: PathInspector,
  guard: GuardOptions,
): ContinuityAnchor {
  guardPath(inspector, anchorPath, 'file', guard);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(anchorPath, 'utf8'));
  } catch {
    failClosed('journal_continuity_anchor_invalid', 'continuity anchor is unreadable');
  }
  const raw = parsed as Record<string, unknown>;
  const anchor: ContinuityAnchor = {
    v: 1,
    journalId: raw.journalId as string,
    registrationId: raw.registrationId as string,
    lastSeq: raw.lastSeq as number,
    lastHash: raw.lastHash as string,
  };
  if (raw.v !== 1 ||
      !isNonEmptyString(anchor.journalId) ||
      !isNonEmptyString(anchor.registrationId) ||
      !Number.isInteger(anchor.lastSeq) || anchor.lastSeq < 1 ||
      typeof anchor.lastHash !== 'string' || !HASH_RE.test(anchor.lastHash) ||
      raw.checksum !== anchorChecksum(anchor)) {
    failClosed('journal_continuity_anchor_invalid', 'continuity anchor failed validation');
  }
  return anchor;
}

/**
 * Atomically replace the anchor with the journal's new tail. The parent
 * directory identity must still be the one validated at open, so a
 * swapped parent cannot redirect the anchor write.
 */
export function writeContinuityAnchor(
  anchorPath: string,
  anchor: ContinuityAnchor,
  inspector: PathInspector,
  guard: GuardOptions,
  expectedParentIdentity: string,
  durability?: DurabilityBinding,
): void {
  const parentIdentity = guardAnchorParent(anchorPath, inspector, guard);
  if (parentIdentity !== expectedParentIdentity) {
    failClosed(
      'journal_continuity_anchor_invalid',
      'continuity anchor parent directory identity changed',
    );
  }
  if (durability) {
    // Publication goes through the durability seam (contract freeze
    // v1): the binding re-validates the parent identity and owns
    // tmp/flush/rename semantics for its platform. An unknown
    // publication outcome surfaces as held, never as success.
    durability.publishAnchor(
      anchorPath,
      Buffer.from(JSON.stringify({
        ...anchor, checksum: anchorChecksum(anchor),
      }), 'utf8'),
      expectedParentIdentity,
    );
    return;
  }
  const parent = path.dirname(anchorPath);
  const tmpPath = path.join(
    parent, `.continuity-anchor-${randomBytes(8).toString('hex')}.tmp`,
  );
  try {
    const tmpFd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeSync(tmpFd, JSON.stringify({
        ...anchor, checksum: anchorChecksum(anchor),
      }));
      fs.fsyncSync(tmpFd);
    } finally {
      fs.closeSync(tmpFd);
    }
    fs.renameSync(tmpPath, anchorPath);
    fsyncDirectory(parent);
  } catch (error) {
    try { fs.unlinkSync(tmpPath); } catch { /* already renamed or gone */ }
    if (error instanceof SidecarError) throw error;
    throw new SidecarError(
      'journal_anchor_update_failed',
      'continuity anchor could not be durably updated; refusing to proceed',
    );
  }
}
