import { describe, expect, it } from 'vitest';
import { formatBytes, formatDateTime, formatRelativeTime, formatUptime } from '@/lib/format';

describe('formatUptime', () => {
  it('formats seconds, minutes, hours and days', () => {
    expect(formatUptime(45)).toBe('45s');
    expect(formatUptime(61)).toBe('1m 1s');
    expect(formatUptime(3661)).toBe('1h 1m');
    expect(formatUptime(90061)).toBe('1d 1h 1m');
  });

  it('returns a dash for invalid input', () => {
    expect(formatUptime(-1)).toBe('—');
    expect(formatUptime(Number.NaN)).toBe('—');
  });
});

describe('formatRelativeTime', () => {
  const now = new Date('2026-12-08T09:00:00.000Z');

  it('formats seconds / minutes / hours / days ago', () => {
    expect(formatRelativeTime('2026-12-08T08:59:30.000Z', now)).toBe('30s ago');
    expect(formatRelativeTime('2026-12-08T08:55:00.000Z', now)).toBe('5m ago');
    expect(formatRelativeTime('2026-12-08T07:00:00.000Z', now)).toBe('2h ago');
    expect(formatRelativeTime('2026-12-05T09:00:00.000Z', now)).toBe('3d ago');
  });

  it('returns a dash for null and the raw value for garbage', () => {
    expect(formatRelativeTime(null, now)).toBe('—');
    expect(formatRelativeTime('not-a-date', now)).toBe('not-a-date');
  });
});

describe('formatDateTime', () => {
  it('returns a dash for null', () => {
    expect(formatDateTime(null)).toBe('—');
  });
});

describe('formatBytes', () => {
  it('formats byte counts', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(2_500_000)).toBe('2.4 MB');
  });
});
