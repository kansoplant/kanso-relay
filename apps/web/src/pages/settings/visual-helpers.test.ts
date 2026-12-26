import { describe, expect, it } from 'vitest';
import type { Invite, Member, SettingsAgent } from '@/lib/identity-api';
import {
  avatarToneFor, filterAgents, filterInvites, filterMembers,
  matchesSearch, memberStatus, normalizeSearch,
} from './visual-helpers';

describe('visual-helpers search normalisation (S2 contract)', () => {
  it('strips dấu and case, maps đ', () => {
    expect(normalizeSearch('Hà Trần')).toBe('ha tran');
    expect(normalizeSearch('Đỗ Phương')).toBe('do phuong');
    expect(normalizeSearch('  MUSE-Peter ')).toBe('muse-peter');
  });

  it('matches name/handle without dấu; empty query matches all', () => {
    expect(matchesSearch('ha nguyen', 'Hà Nguyễn', 'muse-ha')).toBe(true);
    expect(matchesSearch('MUSE-HA', 'Hà Nguyễn', 'muse-ha')).toBe(true);
    expect(matchesSearch('peter', 'Hà Nguyễn', 'muse-ha')).toBe(false);
    expect(matchesSearch('', 'Hà Nguyễn')).toBe(true);
    expect(matchesSearch('x', null, undefined)).toBe(false);
  });

  it('avatar tone is stable per id and rotates across ids', () => {
    expect(avatarToneFor('u1')).toBe(avatarToneFor('u1'));
    const tones = new Set(['u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7', 'u8']
      .map(avatarToneFor));
    expect(tones.size).toBeGreaterThan(1);
  });

  it('filterMembers/filterInvites/filterAgents run on loaded data only', () => {
    const members: Member[] = [
      { id: 'u1', name: 'Hà Trần', email: 'ha@x.vn', role: 'monitor', status: 'active', isSelf: false },
      { id: 'u2', name: 'Nam', email: 'nam@x.vn', role: 'participant', status: 'locked', isSelf: false },
    ];
    expect(filterMembers(members, 'ha tran', 'all', 'all')).toHaveLength(1);
    expect(filterMembers(members, '', 'participant', 'locked')).toHaveLength(1);
    expect(filterMembers(members, '', 'participant', 'active')).toHaveLength(0);
    const invites: Invite[] = [
      { id: 'i1', email: 'a@x.vn', role: 'monitor', status: 'pending', expiresAt: null, createdAt: null },
    ];
    expect(filterInvites(invites, 'A@X')).toHaveLength(1);
    const agents: SettingsAgent[] = [
      { id: 'a1', handle: 'muse-ha', displayName: 'Hà', title: 'Content', status: 'active', activeTokenCount: 0, createdAt: '', updatedAt: '' },
    ];
    expect(filterAgents(agents, '')).toBe(agents);
    expect(filterAgents(agents, 'HA')).toHaveLength(1);
    expect(filterAgents(agents, 'peter')).toHaveLength(0);
    expect(filterAgents(agents, 'content')).toHaveLength(1);
  });

  it('member status always has a label', () => {
    expect(memberStatus(undefined).label).toBe('Đang hoạt động');
    expect(memberStatus('active').label).toBe('Đang hoạt động');
    expect(memberStatus('locked')).toMatchObject({ label: 'Bị khóa', locked: true });
  });
});
