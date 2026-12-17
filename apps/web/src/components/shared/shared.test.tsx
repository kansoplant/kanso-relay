import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ActivityRow, Avatar, ConversationListItem, FilterTabs, GroupAvatar, MessageBubble, RightRail } from './index';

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
    expect(screen.getByLabelText('2 unread')).toBeTruthy();
    expect(screen.getByRole('button').className)
      .toContain('[transition:var(--transition-interactive)]');
  });
  it('message bubble renders sender and content on the right side', () => {
    render(<MessageBubble sender="Peter" role="Content" time="21:47" side="right">Đã kiểm tra</MessageBubble>);
    expect(screen.getByText('Đã kiểm tra')).toBeTruthy();
    expect(screen.getByText('Content')).toBeTruthy();
  });
  it('right rail has Thông tin/Tài liệu/Hoạt động and activity row is event · actor', () => {
    render(<RightRail tab="activity" onTabChange={() => undefined}><ActivityRow event="Message acked" actor="Peter" time="21:47" /></RightRail>);
    expect(screen.getByRole('tab', { name: 'Hoạt động' })).toBeTruthy();
    expect(screen.getByText('Message acked · Peter').className).toContain('leading-[var(--activity-title-leading)]');
    expect(screen.getByText('21:47').className).toContain('leading-[var(--activity-meta-leading)]');
  });
});
