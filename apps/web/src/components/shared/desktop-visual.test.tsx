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
import tokensCss from '../../styles/tokens.css?raw';

const member = (agentId: string, name: string) => ({
  id: `m-${agentId}`, threadId: 't1', agentId,
  agentHandle: `muse-${name.toLowerCase()}`, agentDisplayName: name,
  joinedAt: '2026-12-20T00:00:00Z',
});
const dm: ThreadDto = {
  id: 't1', kind: 'dm', createdByAgentId: 'a1',
  members: [member('a1', 'Hanah'), member('a2', 'Peter')],
  createdAt: '2026-12-20T00:00:00Z', updatedAt: '2026-12-21T02:00:00Z',
};

describe('desktop visual D1-D4', () => {
  it('tokens carry the export scale and columns', () => {
    expect(tokensCss).toContain('"Inter"');
    expect(tokensCss).toContain('"JetBrains Mono"');
    expect(tokensCss).toContain('--text-body-md: 15px');
    expect(tokensCss).toContain('--conversation-list-width:300px');
    expect(tokensCss).toContain('--right-rail-width:320px');
    expect(tokensCss).toContain('--bubble-max-width: 78%');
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
    expect(screen.getByText('Chỉ xem')).toBeInTheDocument();
  });

  it('rail info regions: pill, members Trái/Phải, detail rows', () => {
    render(<ConversationRailContent tab="info" thread={dm}
      permission="Chỉ xem · Được cấp Monitor" documents={[]} />);
    expect(screen.getByText(/Quyền: Chỉ xem/)).toBeInTheDocument();
    expect(screen.getByText('Thành viên (2)')).toBeInTheDocument();
    expect(screen.getByText('Trái')).toBeInTheDocument();
    expect(screen.getByText('Phải')).toBeInTheDocument();
    expect(screen.getByText('Khởi tạo')).toBeInTheDocument();
    expect(screen.getByText('Cập nhật cuối')).toBeInTheDocument();
  });

  it('sidebar: sidebar bg, 68x56 items, Hồ sơ identity block', () => {
    const { container } = render(
      <DesktopSidebar route="monitor" onRoute={vi.fn()}
        items={[{ route: 'messages', label: 'Messenger' },
          { route: 'monitor', label: 'Monitor' }]}
        profileName="Trần Lập" onProfile={vi.fn()} onLogout={vi.fn()} />);
    const aside = container.querySelector('aside')!;
    expect(aside.className).toContain('bg-[var(--bg-sidebar)]');
    expect(screen.getByRole('button', { name: 'Monitor' }).className)
      .toContain('w-[68px]');
    expect(screen.getByText('Hồ sơ')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log out' }))
      .toBeInTheDocument();
  });
});
