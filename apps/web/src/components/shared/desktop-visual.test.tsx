/**
 * Desktop D1-D4 export form: segmented tabs on a subtle track,
 * bubble name/time outside on desktop, rail underline tabs and
 * info regions, sidebar form. Class-level assertions pin the
 * export values jsdom cannot lay out.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { ThreadDto } from '@kanso-relay/shared';
import { FilterTabs, MessageBubble } from './conversation';
import { ConversationHeader } from './conversation-header';
import { ConversationRailContent } from './conversation-rail';
import { DesktopSidebar } from './workspace-nav';
import { memberSideLabels, timelineSide } from './conversation-side';
import { PeopleButton } from './conversation-header';
import tokensCss from '../../styles/tokens.css?raw';

const member = (agentId: string, name: string) => ({
  id: `m-${agentId}`, threadId: 't1',
  principal: {
    kind: 'agent' as const, id: agentId, agentId, userId: null,
    handle: `muse-${name.toLowerCase()}`, displayName: name,
    title: null,
  },
  agentId, agentHandle: `muse-${name.toLowerCase()}`, userId: null,
  agentDisplayName: name,
  joinedAt: '2026-12-20T00:00:00Z',
});
const dm: ThreadDto = {
  id: 't1', kind: 'dm', createdByAgentId: 'a1',
  createdBy: member('a1', 'Hanah').principal,
  hasHumanParticipant: false,
  members: [member('a1', 'Hanah'), member('a2', 'Peter')],
  createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-21T02:00:00Z',
};

describe('desktop visual D1-D4', () => {
  it('R3: desktop tokens are scoped, global tokens unchanged', () => {
    // Global :root keeps the pre-desktop scale, so Settings /
    // Profile / mobile do not regress (heading stays 20/25).
    const root = tokensCss.slice(0,
      tokensCss.indexOf('[data-conversation-surface]'));
    expect(root).toContain('--text-title3: 20px');
    expect(root).toContain('--leading-title3: 25px');
    expect(root).toContain('--text-caption2: 11px');
    expect(root).toContain('--text-body: 17px');
    // Owner chốt 2026-12-23: Inter local, whole app, one family.
    expect(root).toContain('--font-sans: "Inter Variable"');
    expect(root).toContain('--font-mono: var(--font-sans)');
    expect(tokensCss).not.toContain('JetBrains');
    // Export scale exists only inside the md+ surface scope.
    const scope = tokensCss.slice(
      tokensCss.indexOf('@media (min-width: 768px)'));
    expect(scope).toContain('[data-conversation-surface]');
    expect(scope).toContain('--text-title3: 17px');
    expect(scope).toContain('--text-caption2: 12px');
    expect(scope).toContain('--conversation-list-width: 300px');
    expect(scope).toContain('--right-rail-width: 320px');
    expect(scope).toContain('--bubble-max-width: 78%');
    expect(scope).toContain('[data-avatar-size="md"]');
    // R6 closed: font ships locally via Fontsource import in
    // main.tsx (bundled woff2, no runtime CDN); tokens.css
    // itself declares no @font-face.
    expect(tokensCss).not.toMatch(/@font-face\s*{/);
  });

  it('R5: coarse pointers keep >=44px targets', () => {
    expect(tokensCss).toContain('@media (pointer: coarse)');
    expect(tokensCss).toContain('.coarse-touch-target');
    expect(tokensCss).toContain(
      'min-height: var(--touch-target-min) !important');
    expect(tokensCss).toContain(
      'min-width: var(--touch-target-min) !important');
    render(<PeopleButton label="Thêm người quan sát"
      onClick={vi.fn()} />);
    expect(screen.getByRole('button',
      { name: 'Thêm người quan sát' }).className)
      .toContain('coarse-touch-target');
  });

  it('R4: side labels follow the timeline rule, not index', () => {
    // Monitor: creator is left even when listed second.
    expect(memberSideLabels({
      mode: 'monitor', kind: 'dm', createdByAgentId: 'a2',
      memberAgentIds: ['a1', 'a2'],
    })).toEqual({ a1: 'Phải', a2: 'Trái' });
    expect(timelineSide({
      mode: 'monitor', kind: 'dm', createdByAgentId: 'a2',
      senderAgentId: 'a2',
    })).toBe('left');
    // Messenger: own agent is right even when listed first.
    expect(memberSideLabels({
      mode: 'messages', kind: 'dm', ownAgentId: 'a1',
      memberAgentIds: ['a1', 'a2'],
    })).toEqual({ a1: 'Phải', a2: 'Trái' });
    // Group / unknown anchor: no invented labels.
    expect(memberSideLabels({
      mode: 'monitor', kind: 'group', createdByAgentId: 'a1',
      memberAgentIds: ['a1', 'a2'],
    })).toEqual({});
    expect(memberSideLabels({
      mode: 'messages', kind: 'dm', ownAgentId: null,
      memberAgentIds: ['a1', 'a2'],
    })).toEqual({});
    // No anchor: timeline invents no side either.
    expect(timelineSide({
      mode: 'monitor', kind: 'dm', createdByAgentId: null,
      senderAgentId: 'a1',
    })).toBe('group');
    expect(timelineSide({
      mode: 'messages', kind: 'dm', ownAgentId: null,
      senderAgentId: 'a1',
    })).toBe('group');
    // Messenger group: own messages right, others group-left;
    // Monitor group stays all group-left.
    expect(timelineSide({
      mode: 'messages', kind: 'group', ownAgentId: 'a1',
      senderAgentId: 'a1',
    })).toBe('right');
    expect(timelineSide({
      mode: 'messages', kind: 'group', ownAgentId: 'a1',
      senderAgentId: 'a2',
    })).toBe('group');
    expect(timelineSide({
      mode: 'monitor', kind: 'group', createdByAgentId: 'a1',
      senderAgentId: 'a1',
    })).toBe('group');
    expect(memberSideLabels({
      mode: 'monitor', kind: 'dm', createdByAgentId: 'zz',
      memberAgentIds: ['a1', 'a2'],
    })).toEqual({});
    // Human principal (ADR-0033): own human right in
    // Messenger, human creator left in Monitor.
    expect(timelineSide({
      mode: 'messages', kind: 'dm', ownUserId: 'u1',
      senderUserId: 'u1',
    })).toBe('right');
    expect(timelineSide({
      mode: 'messages', kind: 'dm', ownUserId: 'u1',
      senderAgentId: 'a1',
    })).toBe('left');
    expect(memberSideLabels({
      mode: 'messages', kind: 'dm', ownUserId: 'u1',
      memberPrincipalKeys: ['human:u1', 'agent:a1'],
    })).toEqual({ 'human:u1': 'Phải', 'agent:a1': 'Trái' });
    expect(memberSideLabels({
      mode: 'monitor', kind: 'dm', createdByUserId: 'u1',
      memberPrincipalKeys: ['agent:a1', 'human:u1'],
    })).toEqual({ 'agent:a1': 'Phải', 'human:u1': 'Trái' });
  });

  it('segmented tabs sit on a subtle track, selected is white', () => {
    render(<FilterTabs label="Lọc" value="all" onChange={vi.fn()}
      tabs={[{ value: 'all', label: 'Tất cả' },
        { value: 'dm', label: 'Trực tiếp' },
        { value: 'group', label: 'Nhóm' }]} />);
    const track = screen.getByRole('tablist', { name: 'Lọc' });
    expect(track.className).toContain('bg-[var(--bg-subtle)]');
    expect(track.className).toContain('rounded-[var(--radius-sm)]');
    expect(track.className).toContain('p-1');
    const selected = screen.getByRole('tab', { name: 'Tất cả' });
    expect(selected.className).toContain('bg-[var(--bg-surface)]');
    expect(selected.className).toContain('shadow-[var(--shadow-sm)]');
    expect(selected.className).toContain('md:min-h-0');
    expect(selected.className).toContain('coarse-touch-target');
  });

  it('bubble: desktop name above, time below, avatar both sides', () => {
    const { container } = render(
      <MessageBubble sender="Peter" role="Builder" time="10:40" side="right">
        Xin chào
      </MessageBubble>);
    const article = container.querySelector('article')!;
    expect(article.className).toContain('md:max-w-[78%]');
    expect(container.querySelectorAll('time')).toHaveLength(2);
    expect(screen.getAllByText('Peter').length).toBeGreaterThan(1);
  });

  it('header: 64px desktop, Chỉ xem badge, stacked avatar', () => {
    const { container } = render(
      <ConversationHeader title="Hanah, Peter" subtitle="Trực tiếp · 2 thành viên"
        members={['Hanah', 'Peter']} readOnly railOpen={false}
        onOpenRail={vi.fn()} />);
    expect(container.querySelector('header')!.className)
      .toContain('md:h-16');
    expect(screen.getByText('Chỉ xem').className)
      .toContain('hidden');
    expect(screen.getByText('Chỉ xem').className)
      .toContain('md:inline-flex');
  });

  it('rail info regions: pill, members Trái/Phải, detail rows', () => {
    render(<ConversationRailContent tab="info" thread={dm}
      sideLabels={{ a1: 'Trái', a2: 'Phải' }}
      permission="Chỉ xem · Được cấp Monitor" documents={[]} />);
    expect(screen.getByText(/Quyền: Chỉ xem/)).toBeInTheDocument();
    expect(screen.getByText('Thành viên (2)')).toBeInTheDocument();
    expect(screen.getByText('Trái')).toBeInTheDocument();
    expect(screen.getByText('Phải')).toBeInTheDocument();
    expect(screen.getByText('Khởi tạo')).toBeInTheDocument();
    expect(screen.getByText('Cập nhật cuối')).toBeInTheDocument();
  });

  it('sidebar: 88px token, token labels, Hồ sơ identity block', () => {
    // Both --sidebar-width declarations are 88px and the old
    // 64px step-down at ≤899px is gone.
    expect(tokensCss.match(/--sidebar-width:\s*88px/g)).toHaveLength(2);
    expect(tokensCss).not.toContain('--sidebar-width: 76px');
    expect(tokensCss).not.toContain('--sidebar-width:76px');
    expect(tokensCss).not.toMatch(
      /@media \(max-width:899px\)\{:root\{--sidebar-width/);
    const { container } = render(
      <DesktopSidebar route="monitor" onRoute={vi.fn()}
        items={[{ route: 'messages', label: 'Messenger' },
          { route: 'monitor', label: 'Monitor' }]}
        profileName="Trần Lập" onProfile={vi.fn()} onLogout={vi.fn()} />);
    const aside = container.querySelector('aside')!;
    expect(aside.className).toContain('bg-[var(--bg-sidebar)]');
    expect(aside.className).toContain('w-[var(--sidebar-width)]');
    expect(screen.getByRole('button', { name: 'Monitor' }).className)
      .toContain('w-full');
    // Labels at token 12/14, truncating with full-text title so
    // text zoom cannot overflow the rail; aria-labels stay full.
    const label = screen.getByText('Messenger');
    expect(label.className).toContain('truncate');
    expect(label.className)
      .toContain('text-[length:var(--text-label-sm)]');
    expect(label.className)
      .toContain('leading-[var(--leading-label-sm)]');
    expect(label).toHaveAttribute('title', 'Messenger');
    const profile = screen.getByText('Hồ sơ');
    expect(profile.className)
      .toContain('text-[length:var(--text-label-sm)]');
    expect(profile).toHaveAttribute('title', 'Hồ sơ');
    expect(screen.getByRole('button',
      { name: 'Hồ sơ cá nhân (Trần Lập)' })).toBeInTheDocument();
    const logout = screen.getByRole('button', { name: 'Đăng xuất' });
    expect(logout.className)
      .toContain('text-[length:var(--text-label-sm)]');
    expect(logout.className).toContain('truncate');
    expect(logout).toHaveAttribute('title', 'Đăng xuất');
  });
});
