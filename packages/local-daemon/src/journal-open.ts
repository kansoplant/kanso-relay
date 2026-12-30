// Journal open/provisioning: the continuity gate (J2).
//
// The durability binding (contract freeze v1) is resolved and gated
// here, inside open: lock, append+flush and anchor publication all
// go through it, and an unlinked native binding refuses
// `native_unavailable` before any filesystem mutation.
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
import {
  AppendHandle, DurabilityBinding, SingleWriterLock,
} from './durability-contract';
import { defaultDurabilityBinding } from './durability';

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
  /**
   * Durability seam (contract freeze v1): the binding that owns the
   * single-writer lock, segment append+flush and anchor publication
   * for this journal. Defaults to `defaultDurabilityBinding` for the
   * guard platform (POSIX reviewed binding; Windows with no native
   * primitives linked, so open fails closed `native_unavailable`
   * before touching the filesystem). An injected binding whose
   * platform disagrees with the guard, or whose capabilities do not
   * cover append flush + anchor publication, is refused the same
   * way: there is no best-effort durability mode.
   */
  durability?: DurabilityBinding;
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
  appendHandle: AppendHandle;
  segmentName: string;
  lock: SingleWriterLock;
  durability: DurabilityBinding;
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
  const durability = resolveDurability(options, guard);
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

  const lock = durability.acquireSingleWriterLock(
    path.join(options.dir, 'writer.lock'),
  );
  try {
    return openLocked(
      options, inspector, guard, durability, lock, anchorExists, create,
    );
  } catch (error) {
    try { lock.release(); } catch { /* already released */ }
    throw error;
  }
}

/**
 * Resolve the durability binding and gate on its capabilities
 * BEFORE any filesystem mutation: an unlinked/unqualified native
 * binding (Windows Gate 1) refuses `native_unavailable` with the
 * journal and anchor untouched, never a half-provisioned pair.
 */
function resolveDurability(
  options: JournalOptions,
  guard: GuardOptions,
): DurabilityBinding {
  const durability = options.durability ?? defaultDurabilityBinding(
    guard.aclPolicy ?? null,
    guard.platform === 'windows' ? 'win32' : process.platform,
  );
  if (durability.platform !== guard.platform) {
    failClosed(
      'durability_platform_mismatch',
      'durability binding platform disagrees with the path guard',
    );
  }
  const caps = durability.capabilities();
  if (!caps.nativeAvailable || !caps.appendFlush ||
      !caps.anchorPublication) {
    failClosed(
      'native_unavailable',
      'no qualified native durability binding is linked; ' +
        'refusing to open the journal',
    );
  }
  return durability;
}

function openLocked<J extends OpenableJournal>(
  options: JournalOptions,
  inspector: PathInspector,
  guard: GuardOptions,
  durability: DurabilityBinding,
  lock: SingleWriterLock,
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
    return provision(options, inspector, guard, durability, lock, create);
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
    options, inspector, guard, durability, lock, segmentNames, anchor,
    anchorParentIdentity, create,
  );
}

function provision<J extends OpenableJournal>(
  options: JournalOptions,
  inspector: PathInspector,
  guard: GuardOptions,
  durability: DurabilityBinding,
  lock: SingleWriterLock,
  create: (construction: JournalConstruction) => J,
): J {
  const anchorParentIdentity = ensureAnchorParent(
    options.continuityAnchorPath, inspector, guard,
  );
  const journalId = randomBytes(16).toString('hex');
  const name = segmentName(1);
  const segmentPath = path.join(options.dir, name);
  const fd = fs.openSync(segmentPath, 'wx', 0o600);
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  fsyncDirectory(options.dir);
  const journal = create({
    options, inspector, guard, anchorParentIdentity,
    appendHandle: durability.openAppend(segmentPath),
    segmentName: name, lock, durability, records: [], totalBytes: 0,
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
  durability: DurabilityBinding,
  lock: SingleWriterLock,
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
  if (tornTailBytes > 0 && !emptyRecoverySegment) {
    currentSegment = segmentName(segmentNames.length + 1);
    const segmentPath = path.join(options.dir, currentSegment);
    const fd = fs.openSync(segmentPath, 'wx', 0o600);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fsyncDirectory(options.dir);
  } else {
    currentSegment = emptyRecoverySegment ?? segmentNames[segmentNames.length - 1];
  }
  const journal = create({
    options, inspector, guard, anchorParentIdentity,
    appendHandle: durability.openAppend(
      path.join(options.dir, currentSegment),
    ),
    segmentName: currentSegment, lock, durability, records: scan.records,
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
