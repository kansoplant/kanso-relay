// Journal open/provisioning: the continuity gate (J2).
//
// Normal open never creates anything: missing journal directory,
// missing anchor, missing/empty segment and truncated/replaced journal
// all fail closed. Only explicit provisioning creates a journal+anchor
// pair, and even provisioning refuses to recreate a journal whose
// anchor survives, or adopt a journal whose anchor is missing.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { JournalRecord, failClosed, isNonEmptyString } from './types';
import { GENESIS_HASH } from './journal-record';
import {
  GuardOptions, PathInspector, defaultInspector, fsyncDirectory, guardPath,
} from './platform';
import {
  ContinuityAnchor, assertAnchorOutsideJournal, ensureAnchorParent,
  guardAnchorParent, readContinuityAnchor,
} from './continuity-anchor';
import {
  listSegments, scanJournalSegments, segmentName,
  validateAnchorAgainstRecords,
} from './journal-scan';

export interface JournalOptions {
  /** Directory dedicated to this registration. */
  dir: string;
  registrationId: string;
  /**
   * Continuity anchor file, outside `dir`, in an owner-only state
   * directory. Required: without it a lost/replaced journal cannot be
   * distinguished from a fresh one.
   */
  continuityAnchorPath: string;
  /**
   * Provisioning only: create a new journal+anchor pair. Never set on
   * normal startup or recovery; a missing journal must fail closed.
   */
  provisionNewJournal?: boolean;
  inspector?: PathInspector;
  guard?: GuardOptions;
  /** Refuse new intents once the journal reaches this size. */
  maxBytes?: number;
  /** Refuse new intents while this many attempts are unsettled. */
  maxUnsettled?: number;
  nowMs?: () => number;
}

export interface RecoveryInfo {
  tornTailBytes: number;
  sealedSegment: string | null;
  validRecords: number;
}

/** Everything the Journal constructor needs, assembled by open. */
export interface JournalConstruction {
  options: JournalOptions;
  inspector: PathInspector;
  guard: GuardOptions;
  anchorParentIdentity: string;
  fd: number;
  segmentName: string;
  lockFd: number;
  records: JournalRecord[];
  totalBytes: number;
  recovery: RecoveryInfo;
  journalId: string;
  anchor: ContinuityAnchor;
}

/** The slice of Journal that open needs during provisioning/recovery. */
export interface OpenableJournal {
  append(
    transition: 'journal_initialized' | 'recovery_hold',
    binding: null,
    commandId: null,
    detail: Record<string, string | number>,
  ): JournalRecord;
  advanceAnchorToTail(): void;
  close(): void;
}

function pathExists(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

export function openJournal<J extends OpenableJournal>(
  options: JournalOptions,
  create: (construction: JournalConstruction) => J,
): J {
  if (!isNonEmptyString(options.continuityAnchorPath)) {
    failClosed(
      'journal_continuity_anchor_required',
      'a continuity anchor path outside the journal directory is required',
    );
  }
  const fallback = defaultInspector();
  const inspector = options.inspector ?? fallback.inspector;
  const guard: GuardOptions = options.guard ?? { platform: fallback.platform };
  assertAnchorOutsideJournal(options.dir, options.continuityAnchorPath, guard.platform);
  const provision = options.provisionNewJournal === true;
  const dirExists = pathExists(options.dir);
  const anchorExists = pathExists(options.continuityAnchorPath);
  if (!dirExists && anchorExists) {
    failClosed(
      'journal_missing',
      'continuity anchor exists but the journal directory is missing; ' +
        'refusing to recreate it as a fresh journal',
    );
  }
  if (!provision && !dirExists) {
    failClosed('journal_missing', 'journal directory is missing');
  }
  if (!provision && !anchorExists) {
    failClosed(
      'journal_continuity_anchor_missing',
      'continuity anchor is missing; refusing to adopt the journal',
    );
  }
  if (!dirExists) {
    // Provisioning a brand-new pair (anchor proven absent above).
    fs.mkdirSync(options.dir, { recursive: true, mode: 0o700 });
    fsyncDirectory(path.dirname(options.dir));
  }
  guardPath(inspector, options.dir, 'directory', guard);

  const lockPath = path.join(options.dir, 'writer.lock');
  let lockFd: number;
  try {
    lockFd = fs.openSync(lockPath, 'wx', 0o600);
  } catch {
    failClosed('single_writer_lock_held', 'another sidecar writer holds this registration');
  }
  try {
    fs.writeSync(lockFd!, `${process.pid}\n`);
    fs.fsyncSync(lockFd!);
    return openLocked(options, inspector, guard, lockFd!, anchorExists, create);
  } catch (error) {
    try { fs.closeSync(lockFd!); } catch { /* already closed */ }
    try { fs.unlinkSync(lockPath); } catch { /* best effort */ }
    throw error;
  }
}

function openLocked<J extends OpenableJournal>(
  options: JournalOptions,
  inspector: PathInspector,
  guard: GuardOptions,
  lockFd: number,
  anchorExists: boolean,
  create: (construction: JournalConstruction) => J,
): J {
  const { entries, segmentNames } = listSegments(options.dir);
  if (!anchorExists) {
    // Provisioning into a brand-new or pre-created empty directory.
    // Any existing content without an anchor is a journal whose
    // continuity proof is gone: fail closed, never adopt it.
    const content = entries.filter((name) => name !== 'writer.lock');
    if (content.length > 0) {
      failClosed(
        'journal_continuity_anchor_missing',
        'journal content exists without a continuity anchor; refusing to adopt it',
      );
    }
    return provision(options, inspector, guard, lockFd, create);
  }
  const anchorParentIdentity = guardAnchorParent(
    options.continuityAnchorPath, inspector, guard,
  );
  const anchor = readContinuityAnchor(options.continuityAnchorPath, inspector, guard);
  if (anchor.registrationId !== options.registrationId) {
    failClosed(
      'journal_continuity_failed',
      'continuity anchor belongs to another registration',
    );
  }
  if (segmentNames.length === 0) {
    failClosed(
      'journal_missing',
      'continuity anchor exists but the journal has no segments',
    );
  }
  return openExisting(
    options, inspector, guard, lockFd, segmentNames, anchor,
    anchorParentIdentity, create,
  );
}

function provision<J extends OpenableJournal>(
  options: JournalOptions,
  inspector: PathInspector,
  guard: GuardOptions,
  lockFd: number,
  create: (construction: JournalConstruction) => J,
): J {
  const anchorParentIdentity = ensureAnchorParent(
    options.continuityAnchorPath, inspector, guard,
  );
  const journalId = randomBytes(16).toString('hex');
  const name = segmentName(1);
  const fd = fs.openSync(path.join(options.dir, name), 'wx', 0o600);
  fs.fsyncSync(fd);
  fsyncDirectory(options.dir);
  const journal = create({
    options, inspector, guard, anchorParentIdentity, fd,
    segmentName: name, lockFd, records: [], totalBytes: 0,
    recovery: { tornTailBytes: 0, sealedSegment: null, validRecords: 0 },
    journalId,
    anchor: {
      v: 1, journalId, registrationId: options.registrationId,
      lastSeq: 0, lastHash: GENESIS_HASH,
    },
  });
  try {
    journal.append('journal_initialized', null, null, { journalId });
  } catch (error) {
    journal.close();
    throw error;
  }
  return journal;
}

function openExisting<J extends OpenableJournal>(
  options: JournalOptions,
  inspector: PathInspector,
  guard: GuardOptions,
  lockFd: number,
  segmentNames: string[],
  anchor: ContinuityAnchor,
  anchorParentIdentity: string,
  create: (construction: JournalConstruction) => J,
): J {
  const scan = scanJournalSegments(
    options.dir, segmentNames, options.registrationId, inspector, guard,
  );
  const journalId = validateAnchorAgainstRecords(
    anchor, scan.records, options.registrationId,
  );
  const { tornTailBytes, sealedSegment, emptyRecoverySegment } = scan;

  let currentSegment: string;
  let fd: number;
  if (tornTailBytes > 0 && !emptyRecoverySegment) {
    currentSegment = segmentName(segmentNames.length + 1);
    fd = fs.openSync(path.join(options.dir, currentSegment), 'wx', 0o600);
    fs.fsyncSync(fd);
    fsyncDirectory(options.dir);
  } else {
    currentSegment = emptyRecoverySegment ?? segmentNames[segmentNames.length - 1];
    fd = fs.openSync(path.join(options.dir, currentSegment), 'a', 0o600);
  }
  const journal = create({
    options, inspector, guard, anchorParentIdentity, fd,
    segmentName: currentSegment, lockFd, records: scan.records,
    totalBytes: scan.totalBytes,
    recovery: {
      tornTailBytes, sealedSegment, validRecords: scan.records.length,
    },
    journalId, anchor,
  });
  try {
    if (tornTailBytes > 0) {
      journal.append('recovery_hold', null, null, {
        sealedSegment: sealedSegment ?? '',
        tornTailBytes,
        validRecords: scan.records.length,
      });
    } else if (anchor.lastSeq < scan.records.length) {
      // Crash window: segment fsynced, anchor rewrite did not land.
      // The anchor matches a journal prefix, so catch it up.
      journal.advanceAnchorToTail();
    }
  } catch (error) {
    journal.close();
    throw error;
  }
  return journal;
}
