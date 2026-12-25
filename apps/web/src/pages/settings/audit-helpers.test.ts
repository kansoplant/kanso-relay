/**
 * Audit presentation helpers (visual S3, plan mục 4): preset
 * ranges are half-open [local day start, next local day
 * start) in UTC, action labels fall back to the raw code,
 * client search only touches loaded rows.
 */
import { describe, expect, it } from 'vitest';
import type { SettingsAuditEntry } from '@/lib/identity-api';
import {
  AUDIT_ACTION_OPTIONS, auditActionLabel, auditActorKind,
  auditActorLabel, auditPresetRange,
  filterAuditRows, formatAuditTime,
} from './audit-helpers';

describe('auditPresetRange (half-open local range → UTC)', () => {
  // Local 2026-12-24 15:30 in whatever zone the test runs in:
  // bounds must be local midnights, never 23:59:59.999.
  const now = new Date(2026, 11, 24, 15, 30, 0);

  it('today is [local midnight, tomorrow local midnight)', () => {
    const { from, to } = auditPresetRange('today', now);
    expect(new Date(from)).toEqual(new Date(2026, 11, 24));
    expect(new Date(to)).toEqual(new Date(2026, 11, 25));
  });

  it('7d starts 6 local days back, 30d starts 29 back', () => {
    expect(new Date(auditPresetRange('7d', now).from))
      .toEqual(new Date(2026, 11, 18));
    expect(new Date(auditPresetRange('30d', now).from))
      .toEqual(new Date(2026, 10, 25));
    expect(new Date(auditPresetRange('7d', now).to))
      .toEqual(new Date(2026, 11, 25));
    expect(new Date(auditPresetRange('30d', now).to))
      .toEqual(new Date(2026, 11, 25));
  });

  it('never emits an end-of-day 23:59:59.999 bound', () => {
    for (const preset of ['today', '7d', '30d'] as const) {
      const { from, to } = auditPresetRange(preset, now);
      expect(from).not.toContain('23:59:59');
      expect(to).not.toContain('23:59:59');
      expect(new Date(to).getMilliseconds()).toBe(0);
    }
  });
});

describe('audit labels', () => {
  it('translates known codes, keeps unknown codes raw', () => {
    expect(auditActionLabel('allowlist.add'))
      .toBe('Thêm dòng danh sách cho phép');
    expect(auditActionLabel('future.unknown_action'))
      .toBe('future.unknown_action');
    expect(auditActionLabel('message.send')).toBe('Gửi tin nhắn');
    const labels = AUDIT_ACTION_OPTIONS.map((o) => o.label);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('classifies actor kind without hiding the raw actor', () => {
    expect(auditActorKind('human:user-1')).toBe('Người');
    expect(auditActorKind('muse-hanah')).toBe('Agent');
    expect(auditActorKind('system')).toBe('Hệ thống');
    expect(auditActorLabel('human:12345678-aaaa-bbbb'))
      .toBe('Người dùng · 12345678');
    expect(auditActorLabel('muse-hanah')).toBe('muse-hanah');
  });

  it('formats compact tabular local time', () => {
    const iso = new Date(2026, 11, 21, 8, 14, 22).toISOString();
    expect(formatAuditTime(iso)).toBe('21/12 08:14:22');
    expect(formatAuditTime('not-a-date')).toBe('not-a-date');
  });
});

describe('filterAuditRows (loaded rows only)', () => {
  const rows: SettingsAuditEntry[] = [
    {
      id: '1', createdAt: '2026-12-22T01:00:00Z',
      actor: 'human:user-owner', action: 'allowlist.add',
      targetType: 'allowlist', targetId: 'entry-1',
    },
    {
      id: '2', createdAt: '2026-12-22T02:00:00Z',
      actor: 'muse-hanah', action: 'token.issue',
      targetType: 'token', targetId: 'tok-1',
    },
  ];

  it('matches label, raw code and actor, diacritic-insensitive', () => {
    expect(filterAuditRows(rows, 'danh sach cho phep'))
      .toEqual([rows[0]]);
    expect(filterAuditRows(rows, 'token.issue')).toEqual([rows[1]]);
    expect(filterAuditRows(rows, 'HANAH')).toEqual([rows[1]]);
    expect(filterAuditRows(rows, '')).toEqual(rows);
    expect(filterAuditRows(rows, 'không khớp')).toEqual([]);
  });
});
