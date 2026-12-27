import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActivityRow, Avatar, ConversationListItem, ConversationRailContent, documentsFromMessages, FilterTabs, GroupAvatar, MessageBubble, RightRail } from './index';

describe('shared UI components (M8.5 Slice 1)', () => {
  it('group avatar stacks members with count badge', () => {
    render(<GroupAvatar members={['Hanah', 'Peter', 'Ethan', 'Tony']} memberCount={4} />);
    expect(screen.getByRole('img', { name: 'Group of 4 members' })).toBeTruthy();
    expect(screen.getByText('4')).toBeTruthy();
  });
  it('avatar shows initials and presence', () => {
    render(<Avatar name="Hanah Tran" presence="active" />);
    expect(screen.getByText('HT')).toBeTruthy();
    expect(screen.getByLabelText('presence active')).toBeTruthy();
  });
  it('filter tabs use Cá nhân / Trực tiếp labels and switch', () => {
    const onChange = vi.fn();
    render(<FilterTabs label="Monitor" value="direct" onChange={onChange}
      tabs={[{ value: 'all', label: 'Tất cả' }, { value: 'direct', label: 'Trực tiếp' }, { value: 'group', label: 'Nhóm' }]} />);
    expect(screen.getByRole('tab', { name: 'Trực tiếp' }).className)
      .toContain('[transition:var(--transition-interactive)]');
    fireEvent.click(screen.getByRole('tab', { name: 'Nhóm' }));
    expect(onChange).toHaveBeenCalledWith('group');
  });
  it('group conversation badge uses memberCount independent of shown members', () => {
    render(<ConversationListItem title="Nhóm" group members={['Hanah', 'Peter']} memberCount={12} />);
    expect(screen.getByRole('img', { name: 'Group of 12 members' })).toBeTruthy();
    expect(screen.getByText('12')).toBeTruthy();
  });
  it('conversation item shows preview, time and unread', () => {
    render(<ConversationListItem title="Peter" preview="Komorebi sẵn sàng" time="21:32" unread={2} selected />);
    expect(screen.getByText('Komorebi sẵn sàng')).toBeTruthy();
    expect(screen.getByLabelText('2 tin chưa đọc')).toBeTruthy();
    expect(screen.getByRole('button').className)
      .toContain('[transition:var(--transition-interactive)]');
  });
  it('message bubble renders sender and content on the right side', () => {
    render(<MessageBubble sender="Peter" role="Content" time="21:47" side="right">Đã kiểm tra</MessageBubble>);
    expect(screen.getByText('Đã kiểm tra')).toBeTruthy();
    expect(screen.getAllByText('Content').length).toBeGreaterThan(0);
  });
  it('right rail has Thông tin/File/Hoạt động and activity row is event · actor', () => {
    render(<RightRail tab="activity" onTabChange={() => undefined}><ActivityRow event="Message acked" actor="Peter" time="21:47" /></RightRail>);
    expect(screen.getByRole('tab', { name: 'Hoạt động' })).toBeTruthy();
    expect(screen.getByText('Message acked · Peter').className).toContain('leading-[var(--activity-title-leading)]');
    expect(screen.getByText('21:47').className).toContain('leading-[var(--activity-meta-leading)]');
  });
  it('right rail is height-bounded with its own scroll and token width', () => {
    const { container } = render(<RightRail tab="activity" onTabChange={() => undefined}><p>Hoạt động dài</p></RightRail>);
    const rail = container.querySelector('aside');
    expect(rail?.className).toContain('flex-1');
    expect(rail?.className).toContain('min-h-0');
    expect(rail?.className).toContain('w-full');
    const scroller = container.querySelector('[data-rail-scroll]');
    expect(scroller?.className).toContain('min-h-0');
    expect(scroller?.className).toContain('flex-1');
    expect(scroller?.className).toContain('overflow-y-auto');
    expect(scroller?.className).toContain('overscroll-contain');
  });

  it('right rail info shows real thread, permission and members', () => {
    const agentMember = (id: string, agentId: string, handle: string) => ({
      id, threadId: 't1',
      principal: {
        kind: 'agent' as const, id: agentId, agentId, userId: null,
        handle, displayName: null, title: null,
      },
      agentId, agentHandle: handle, userId: null,
      joinedAt: '2026-12-17T01:00:00Z',
    });
    const thread = { id: 't1', kind: 'group' as const, createdByAgentId: 'a1',
      createdBy: agentMember('m1', 'a1', 'Hanah').principal,
      hasHumanParticipant: false,
      createdAt: '2026-12-17T01:00:00Z', updatedAt: '2026-12-17T02:00:00Z',
      members: [
        agentMember('m1', 'a1', 'Hanah'),
        agentMember('m2', 'a2', 'Peter'),
      ] };
    render(<ConversationRailContent tab="info" thread={thread}
      permission="Chỉ xem · Được cấp Monitor" documents={[]} />);
    expect(screen.getByText(/Quyền: Chỉ xem · Được cấp Monitor/)).toBeTruthy();
    expect(screen.getByText(/Nhóm · 2 thành viên/)).toBeTruthy();
    expect(screen.getAllByText('Peter').length).toBeGreaterThan(0);
  });
  it('documents extract image/video/file/link with sender and filter', () => {
    const docs = documentsFromMessages([
      { id: '1', senderHandle: 'Peter', createdAt: '2026-12-17T01:00:00Z', parts: [
        { type: 'image', assetId: 'a', filename: 'moss.png', mimeType: 'image/png', sizeBytes: 10, sha256: 'x' },
        { type: 'text', text: 'xem https://example.com/ke-hoach nhé' },
      ] },
      { id: '2', senderHandle: 'Hanah', createdAt: '2026-12-17T02:00:00Z', parts: [
        { type: 'file', assetId: 'b', filename: 'reel.mp4', mimeType: 'video/mp4', sizeBytes: 20, sha256: 'y' },
      ] },
    ]);
    expect(docs.map((d) => d.kind)).toEqual(['video', 'image', 'link']);
    const thread = { id: 't1', kind: 'dm' as const, createdByAgentId: null,
      createdBy: null, hasHumanParticipant: false,
      createdAt: '2026-12-17T01:00:00Z', updatedAt: '2026-12-17T02:00:00Z', members: [] };
    render(<ConversationRailContent tab="documents" thread={thread} permission="Tham gia"
      documents={docs} onDownload={async () => new Blob()} />);
    expect(screen.getByText('moss.png')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Liên kết' }));
    const link = screen.getByRole('link', { name: /example\.com\/ke-hoach/ });
    expect(link.getAttribute('href')).toBe('https://example.com/ke-hoach');
    expect(link.getAttribute('title')).toBe('https://example.com/ke-hoach');
    expect(screen.getByRole('button', { name: 'Liên kết' }).className).toContain('rounded-[var(--radius-pill)]');
    expect(screen.queryByText('moss.png')).toBeNull();
  });
  it('activity tab renders recorded Relay events only', () => {
    const thread = { id: 't1', kind: 'dm' as const, createdByAgentId: null,
      createdBy: null, hasHumanParticipant: false,
      createdAt: '2026-12-17T01:00:00Z', updatedAt: '2026-12-17T02:00:00Z', members: [] };
    render(<ConversationRailContent tab="activity" thread={thread} permission="Tham gia"
      documents={[]} activity={[
        { eventType: 'message.acked', actorId: 'peter', actorName: 'Peter', threadId: 't1', objectId: 'm1', occurredAt: '2026-12-17T02:00:00Z' },
        { eventType: 'grant.issued', actorId: 'owner', actorName: 'Owner', threadId: 't1', objectId: 'g1', occurredAt: '2026-12-17T01:30:00Z' },
      ]} />);
    expect(screen.getByText('Đã xác nhận truyền tin (ACK) · Peter')).toBeTruthy();
    expect(screen.getByText('Đã cấp quyền Monitor · Owner')).toBeTruthy();
  });
  it('admin metadata view never lists documents', () => {
    const thread = { id: 't1', kind: 'dm' as const, createdByAgentId: null,
      createdBy: null, hasHumanParticipant: false,
      createdAt: '2026-12-17T01:00:00Z', updatedAt: '2026-12-17T02:00:00Z', members: [] };
    render(<ConversationRailContent tab="documents" thread={thread}
      permission="Metadata only" documents={null} />);
    expect(screen.getByText('File cần quyền xem nội dung')).toBeTruthy();
  });
});
