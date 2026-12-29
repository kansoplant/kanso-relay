// Journal record framing: magic + length + JSON payload + SHA-256 trailer.
//
// The payload carries seq, the attempt binding, prevHash and its own hash
// (SHA-256 of the canonical payload without the hash field). The trailer
// checksum makes a torn or bit-flipped tail detectable on read-back; the
// hash chain makes deletion/reordering of whole records detectable.
// A bad frame with more bytes after it is mid-journal corruption; a bad or
// incomplete final frame is a torn tail, i.e. a transition that may or may
// not have happened -- never proof that it did not (spec 4.4.5/4.4.6).

import { createHash } from 'node:crypto';
import { JournalRecord, failClosed } from './types';

const MAGIC = Buffer.from('KJR1', 'ascii');
const HEADER_BYTES = MAGIC.length + 4;
const TRAILER_BYTES = 32;
export const GENESIS_HASH = '0'.repeat(64);
const MAX_PAYLOAD_BYTES = 64 * 1024;

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(',')}}`;
}

export type RecordDraft = Omit<JournalRecord, 'hash'>;

export function sealRecord(draft: RecordDraft): JournalRecord {
  const hash = sha256Hex(canonicalJson(draft));
  return { ...draft, hash };
}

export function encodeFrame(record: JournalRecord): Buffer {
  const payload = Buffer.from(canonicalJson(record), 'utf8');
  if (payload.length > MAX_PAYLOAD_BYTES) {
    failClosed('journal_record_too_large', 'journal record exceeds frame cap');
  }
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header, 0);
  header.writeUInt32LE(payload.length, MAGIC.length);
  const trailer = createHash('sha256').update(payload).digest();
  return Buffer.concat([header, payload, trailer]);
}

export interface ScanResult {
  records: JournalRecord[];
  /** Bytes of valid frames consumed. */
  validBytes: number;
  /** Bytes after the last valid frame that form a torn/corrupt tail. */
  tornTailBytes: number;
}

function parsePayload(payload: Buffer): JournalRecord | null {
  try {
    const parsed = JSON.parse(payload.toString('utf8')) as JournalRecord;
    if (parsed.v !== 1 || typeof parsed.seq !== 'number') return null;
    const { hash, ...draft } = parsed;
    if (typeof hash !== 'string' || sha256Hex(canonicalJson(draft)) !== hash) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Scan one segment buffer. Throws journal_integrity_failed on corruption
 * that is followed by more data, on seq gaps and on hash-chain breaks.
 * An incomplete/invalid final frame is reported as a torn tail.
 */
export function scanSegment(
  buf: Buffer,
  expectedSeq: number,
  expectedPrevHash: string,
): ScanResult {
  const records: JournalRecord[] = [];
  let offset = 0;
  let seq = expectedSeq;
  let prevHash = expectedPrevHash;
  while (offset < buf.length) {
    const remaining = buf.length - offset;
    if (remaining < HEADER_BYTES) break; // torn tail
    if (!buf.subarray(offset, offset + MAGIC.length).equals(MAGIC)) {
      // Garbage where a frame should start: only a tail can be torn.
      if (records.length === 0 && offset === 0 && remaining > 0) {
        failClosed('journal_integrity_failed', 'segment does not start with a frame');
      }
      break;
    }
    const len = buf.readUInt32LE(offset + MAGIC.length);
    const frameBytes = HEADER_BYTES + len + TRAILER_BYTES;
    if (len === 0 || len > MAX_PAYLOAD_BYTES || remaining < frameBytes) {
      break; // torn tail (partial write)
    }
    const payload = buf.subarray(offset + HEADER_BYTES, offset + HEADER_BYTES + len);
    const trailer = buf.subarray(offset + HEADER_BYTES + len, offset + frameBytes);
    const checksumOk = createHash('sha256').update(payload).digest().equals(trailer);
    const record = checksumOk ? parsePayload(payload) : null;
    if (!record) {
      if (offset + frameBytes < buf.length) {
        failClosed(
          'journal_integrity_failed',
          'corrupt journal record followed by more data',
        );
      }
      break; // corrupt final frame == torn tail, transition unknown
    }
    if (record.seq !== seq) {
      failClosed('journal_integrity_failed', `journal seq gap at ${record.seq}`);
    }
    if (record.prevHash !== prevHash) {
      failClosed('journal_integrity_failed', 'journal hash chain break');
    }
    records.push(record);
    seq += 1;
    prevHash = record.hash;
    offset += frameBytes;
  }
  return { records, validBytes: offset, tornTailBytes: buf.length - offset };
}
