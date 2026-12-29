// Journal segment discovery, scanning and anchor validation on open.
//
// This is the read-back half of continuity (J2): segment names must be
// contiguous from journal-000001.seg, empty segments are lost/replaced
// journals (a provisioned journal always has a genesis record), a torn
// segment is only legitimate as the last segment or sealed by a
// recovery_hold in the next segment, and the continuity anchor must
// match a prefix of the hash chain under the genesis journalId.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { JournalRecord, failClosed, isNonEmptyString } from './types';
import { GENESIS_HASH, scanSegment } from './journal-record';
import { GuardOptions, PathInspector, guardPath } from './platform';
import { ContinuityAnchor } from './continuity-anchor';

export const SEGMENT_RE = /^journal-(\d{6})\.seg$/;

export function segmentName(index: number): string {
  return `journal-${String(index).padStart(6, '0')}.seg`;
}

/** List directory entries and validate segment contiguity. */
export function listSegments(dir: string): {
  entries: string[];
  segmentNames: string[];
} {
  const entries = fs.readdirSync(dir);
  for (const name of entries) {
    if (name.startsWith('journal-') && name.endsWith('.seg') &&
        !SEGMENT_RE.test(name)) {
      failClosed('journal_integrity_failed', `malformed segment name: ${name}`);
    }
  }
  const segmentNames = entries.filter((name) => SEGMENT_RE.test(name)).sort();
  segmentNames.forEach((name, index) => {
    if (name !== segmentName(index + 1)) {
      failClosed(
        'journal_integrity_failed',
        `journal segment sequence gap: expected ${segmentName(index + 1)}, found ${name}`,
      );
    }
  });
  return { entries, segmentNames };
}

export interface JournalScan {
  records: JournalRecord[];
  totalBytes: number;
  /** Torn bytes awaiting recovery on this open (0 if already sealed). */
  tornTailBytes: number;
  sealedSegment: string | null;
  /** Empty final segment created to seal a torn predecessor, if any. */
  emptyRecoverySegment: string | null;
}

export function scanJournalSegments(
  dir: string,
  segmentNames: string[],
  registrationId: string,
  inspector: PathInspector,
  guard: GuardOptions,
): JournalScan {
  const records: JournalRecord[] = [];
  let totalBytes = 0;
  let tornTailBytes = 0;
  let sealedSegment: string | null = null;
  let pendingSealed: { name: string; tornBytes: number } | null = null;
  let emptyRecoverySegment: string | null = null;

  segmentNames.forEach((name, index) => {
    const segmentPath = path.join(dir, name);
    guardPath(inspector, segmentPath, 'file', guard);
    const buf = fs.readFileSync(segmentPath);
    totalBytes += buf.length;
    if (buf.length === 0) {
      // Only an empty final segment created to seal a torn predecessor
      // (crash before recovery_hold) is legitimate.
      if (index === segmentNames.length - 1 && pendingSealed) {
        emptyRecoverySegment = name;
        return;
      }
      failClosed('journal_empty', `journal segment is empty: ${name}`);
    }
    const last = records[records.length - 1];
    const scan = scanSegment(
      buf, last ? last.seq + 1 : 1, last ? last.hash : GENESIS_HASH,
    );
    if (pendingSealed) {
      const first = scan.records[0];
      if (!first || first.transition !== 'recovery_hold' ||
          first.detail.sealedSegment !== pendingSealed.name) {
        failClosed(
          'journal_integrity_failed',
          'sealed torn segment is not followed by its recovery_hold record',
        );
      }
      pendingSealed = null;
    }
    for (const record of scan.records) {
      if (record.registrationId !== registrationId) {
        failClosed('journal_integrity_failed', 'journal belongs to another registration');
      }
      records.push(record);
    }
    if (scan.tornTailBytes > 0) {
      if (index === segmentNames.length - 1) {
        tornTailBytes = scan.tornTailBytes;
        sealedSegment = name;
      } else {
        pendingSealed = { name, tornBytes: scan.tornTailBytes };
      }
    }
  });
  // Assignments happen inside the forEach closure; widen back for TS.
  const pending = pendingSealed as { name: string; tornBytes: number } | null;
  const emptySegment = emptyRecoverySegment as string | null;
  if (pending && emptySegment) {
    tornTailBytes = pending.tornBytes;
    sealedSegment = pending.name;
  }
  return {
    records, totalBytes, tornTailBytes, sealedSegment,
    emptyRecoverySegment: emptySegment,
  };
}

/**
 * Validate genesis + anchor against the scanned records; returns the
 * journalId. Anchor behind the tail is accepted (crash window, caught
 * up by the caller); anchor ahead or divergent fails closed.
 */
export function validateAnchorAgainstRecords(
  anchor: ContinuityAnchor,
  records: JournalRecord[],
  registrationId: string,
): string {
  if (anchor.registrationId !== registrationId) {
    failClosed(
      'journal_continuity_failed',
      'continuity anchor belongs to another registration',
    );
  }
  if (records.length === 0) {
    failClosed('journal_empty', 'journal has no valid records');
  }
  const genesis = records[0];
  if (genesis.transition !== 'journal_initialized' ||
      !isNonEmptyString(genesis.detail.journalId)) {
    failClosed(
      'journal_continuity_failed',
      'journal has no genesis record; refusing to adopt it',
    );
  }
  const journalId = genesis.detail.journalId as string;
  if (anchor.journalId !== journalId) {
    failClosed(
      'journal_continuity_failed',
      'journal identity does not match the continuity anchor; ' +
        'the journal was replaced',
    );
  }
  if (anchor.lastSeq > records.length) {
    failClosed(
      'journal_continuity_failed',
      'continuity anchor is ahead of the journal; records were lost',
    );
  }
  if (records[anchor.lastSeq - 1].hash !== anchor.lastHash) {
    failClosed(
      'journal_continuity_failed',
      'journal hash chain diverges from the continuity anchor',
    );
  }
  return journalId;
}
