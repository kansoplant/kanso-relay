import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const HOOK_SCRIPT = resolve(__dirname, '../../../../apps/hook/hook.sh');
export const OUTBOX_SCRIPT = resolve(__dirname, '../../../../apps/hook/outbox.sh');
export const API_DIST_MAIN = resolve(__dirname, '../../dist/main.js');
export const MCP_ACCEPT = 'application/json, text/event-stream';

/** Epoch-ms timestamp. All latency math in this harness uses this. */
export const nowMs = (): number => Date.now();

export function median(values: number[]): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Nearest-rank percentile (p95 of [x] is x; p95 of [] is NaN). */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1];
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });

// ---- Results ---------------------------------------------------------------

export function resultsDir(): string {
  return (
    process.env.M3_RESULTS_DIR ??
    resolve(__dirname, '../m3-results')
  );
}

/**
 * Append one JSON object per line to `<resultsDir>/<runName>.jsonl`
 * (created if missing) and return the file path. A first line with
 * `{"run": ..., "meta": ...}` is written once per file, so a reader
 * can tell fast smoke from a real measurement run without guessing.
 */
export function writeJsonl(
  runName: string,
  meta: Record<string, unknown>,
  rows: Record<string, unknown>[],
): string {
  const dir = resultsDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${runName}.jsonl`);
  const lines: string[] = [];
  if (!existsSync(path)) {
    lines.push(JSON.stringify({ run: runName, meta, recordedAt: new Date().toISOString() }));
  }
  for (const row of rows) lines.push(JSON.stringify(row));
  writeFileSync(path, `${lines.join('\n')}\n`, { flag: 'a' });
  return path;
}

/** Write a whole-object summary JSON next to the JSONL; returns path. */
export function writeSummaryJson(runName: string, summary: Record<string, unknown>): string {
  const dir = resultsDir();
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${runName}.summary.json`);
  writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`);
  return path;
}

// ---- Test app --------------------------------------------------------------
