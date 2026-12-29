// Append-only durable journal for one registration (spec 4).
//
// Inside the per-registration directory: journal-000001.seg, ... segments,
// snapshot.json (derived cache, never truth), writer.lock (single writer).
// Outside it, at a caller-configured path: the continuity anchor
// (journalId + tail seq/hash; see continuity-anchor.ts). Open/provisioning
// and the continuity gate live in journal-open.ts / journal-scan.ts.
//
// The first record is a genesis record (journal_initialized) carrying a
// random journalId, binding the hash chain to this journal instance.
// Every append writes the whole frame, fsyncs the segment, then
// atomically rewrites the anchor before returning; callers must not take
// the next side-effect step until the append returns.
//
// Single writer: O_EXCL lock held for the process lifetime; on POSIX a
// crash leaves it behind, failing closed until an operator confirms the
// old process is dead. Windows needs its native binding (LockFileEx,
// write-through anchor replace, FlushFileBuffers directory flush)
// during Windows qualification (spec 4.6/10.2); no Windows durability
// claim is made here.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  AttemptBinding, JournalRecord, RecordDetail, Transition, failClosed,
} from './types';
import { GENESIS_HASH, encodeFrame, sealRecord } from './journal-record';
import { GuardOptions, PathInspector, fsyncDirectory } from './platform';
import { ContinuityAnchor, writeContinuityAnchor } from './continuity-anchor';
import { deriveAttempts, isClosed } from './attempt-machine';
import {
  JournalConstruction, JournalOptions, RecoveryInfo, openJournal,
} from './journal-open';

export type { JournalOptions, RecoveryInfo } from './journal-open';

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/** Journal records are immutable once sealed; freeze against mutation. */
function freezeRecord(record: JournalRecord): void {
  if (record.binding) Object.freeze(record.binding);
  Object.freeze(record.detail);
  Object.freeze(record);
}
const DEFAULT_MAX_UNSETTLED = 128;

export class Journal {
  private readonly options: JournalOptions;
  private readonly inspector: PathInspector;
  private readonly guard: GuardOptions;
  private readonly anchorParentIdentity: string;
  private readonly fd: number;
  private readonly segmentName: string;
  private readonly lockFd: number;
  private records: JournalRecord[];
  private totalBytes: number;
  private closed = false;
  private anchor: ContinuityAnchor;
  readonly journalId: string;
  readonly recovery: RecoveryInfo;

  private constructor(construction: JournalConstruction) {
    this.options = construction.options;
    this.inspector = construction.inspector;
    this.guard = construction.guard;
    this.anchorParentIdentity = construction.anchorParentIdentity;
    this.fd = construction.fd;
    this.segmentName = construction.segmentName;
    this.lockFd = construction.lockFd;
    this.records = construction.records;
    for (const record of this.records) freezeRecord(record);
    this.totalBytes = construction.totalBytes;
    this.recovery = construction.recovery;
    this.journalId = construction.journalId;
    this.anchor = construction.anchor;
  }

  static open(options: JournalOptions): Journal {
    return openJournal(options, (construction) => new Journal(construction));
  }

  get allRecords(): readonly JournalRecord[] {
    return this.records;
  }

  get lastSeq(): number {
    return this.records.length === 0 ? 0 : this.records[this.records.length - 1].seq;
  }

  get lastHash(): string {
    return this.records.length === 0
      ? GENESIS_HASH
      : this.records[this.records.length - 1].hash;
  }

  get byteSize(): number {
    return this.totalBytes;
  }

  get currentSegmentName(): string {
    return this.segmentName;
  }

  /** Current continuity anchor; admission/canonical requests carry it. */
  get continuityAnchor(): ContinuityAnchor {
    return { ...this.anchor };
  }

  /** Durably rewrite the anchor to the current journal tail. */
  advanceAnchorToTail(): void {
    const next: ContinuityAnchor = {
      v: 1,
      journalId: this.journalId,
      registrationId: this.options.registrationId,
      lastSeq: this.lastSeq,
      lastHash: this.lastHash,
    };
    writeContinuityAnchor(
      this.options.continuityAnchorPath, next,
      this.inspector, this.guard, this.anchorParentIdentity,
    );
    this.anchor = next;
  }

  /**
   * Append one transition, fsync the segment, then durably advance the
   * continuity anchor, before returning. Callers must not take the next
   * side-effect step until this returns (spec 6.1 ordering). If the
   * anchor update fails the record is durable locally but this throws,
   * so the caller still must not proceed.
   */
  append(
    transition: Transition,
    binding: AttemptBinding | null,
    commandId: string | null,
    detail: RecordDetail = {},
  ): JournalRecord {
    if (this.closed) failClosed('journal_closed', 'journal is closed');
    if (transition === 'journal_initialized' && this.records.length > 0) {
      failClosed('journal_integrity_failed', 'genesis record must be first');
    }
    if (transition !== 'journal_initialized' && this.records.length === 0) {
      failClosed('journal_integrity_failed', 'journal has no genesis record');
    }
    if (transition === 'intent_prepared') this.assertCapacity();
    const record = sealRecord({
      v: 1,
      seq: this.lastSeq + 1,
      tsMs: (this.options.nowMs ?? Date.now)(),
      registrationId: this.options.registrationId,
      commandId: commandId ?? binding?.commandId ?? null,
      transition,
      binding: binding ? { ...binding } : null,
      detail: { ...detail },
      prevHash: this.lastHash,
    });
    const frame = encodeFrame(record);
    freezeRecord(record);
    fs.writeSync(this.fd, frame);
    fs.fsyncSync(this.fd);
    this.records.push(record);
    this.totalBytes += frame.length;
    this.advanceAnchorToTail();
    return record;
  }

  private assertCapacity(): void {
    const maxBytes = this.options.maxBytes ?? DEFAULT_MAX_BYTES;
    const maxUnsettled = this.options.maxUnsettled ?? DEFAULT_MAX_UNSETTLED;
    if (this.totalBytes >= maxBytes) {
      failClosed('journal_capacity', 'journal byte cap reached; refusing new intent');
    }
    const unsettled = [...deriveAttempts(this.records).values()]
      .filter((attempt) => !isClosed(attempt)).length;
    if (unsettled >= maxUnsettled) {
      failClosed('journal_capacity', 'unsettled attempt cap reached; refusing new intent');
    }
  }

  /** Derived cache only: atomic replace + directory fsync (spec 4.4.4). */
  writeSnapshot(): void {
    const dir = this.options.dir;
    const snapshot = {
      v: 1,
      journalId: this.journalId,
      registrationId: this.options.registrationId,
      lastSeq: this.lastSeq,
      lastHash: this.lastHash,
      attempts: [...deriveAttempts(this.records).values()].map((a) => ({
        commandId: a.commandId,
        lastTransition: a.lastTransition,
        outcome: a.outcome,
        evidenceId: a.evidenceId,
      })),
    };
    const tmpName = `.snapshot-${randomBytes(8).toString('hex')}.tmp`;
    const tmpPath = path.join(dir, tmpName);
    const tmpFd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeSync(tmpFd, JSON.stringify(snapshot));
      fs.fsyncSync(tmpFd);
    } finally {
      fs.closeSync(tmpFd);
    }
    fs.renameSync(tmpPath, path.join(dir, 'snapshot.json'));
    fsyncDirectory(dir);
  }

  /** True only when the snapshot exactly matches the journal tail. */
  snapshotMatchesJournal(): boolean {
    try {
      const raw = fs.readFileSync(path.join(this.options.dir, 'snapshot.json'), 'utf8');
      const snapshot = JSON.parse(raw) as Record<string, unknown>;
      return snapshot.journalId === this.journalId &&
        snapshot.registrationId === this.options.registrationId &&
        snapshot.lastSeq === this.lastSeq &&
        snapshot.lastHash === this.lastHash;
    } catch {
      return false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { fs.closeSync(this.fd); } catch { /* already closed */ }
    try { fs.closeSync(this.lockFd); } catch { /* already closed */ }
    try { fs.unlinkSync(path.join(this.options.dir, 'writer.lock')); } catch { /* gone */ }
  }

  /**
   * Test seam modelling an OS lock released by process death: drops the
   * lock and file handles without writing anything else. Production code
   * must never call this; a real crash is what releases the lock.
   */
  simulateCrashForTest(): void {
    this.closed = true;
    try { fs.closeSync(this.fd); } catch { /* already closed */ }
    try { fs.closeSync(this.lockFd); } catch { /* already closed */ }
    try { fs.unlinkSync(path.join(this.options.dir, 'writer.lock')); } catch { /* gone */ }
  }
}
