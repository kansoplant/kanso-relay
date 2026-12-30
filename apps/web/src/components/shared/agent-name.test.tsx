import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AgentNameTitle } from './agent-name';
import { ConversationHeader } from './conversation-header';
import { ConversationListItem } from './conversation';

describe('agent name main line, job title small below', () => {
  it('list: name 15/20 semibold, title 12/16 secondary subline', () => {
    render(
      <AgentNameTitle name="Peter"
        title="Content Marketing Specialist" meta="Agent" />,
    );
    const name = screen.getByText('Peter');
    expect(name.className).toContain('text-[length:var(--text-subheadline)]');
    expect(name.className).toContain('font-semibold');
    const sub = screen.getByText(
      'Content Marketing Specialist · Agent');
    expect(sub.className).toContain('text-[length:var(--text-caption1)]');
    expect(sub.className).toContain('text-[var(--text-secondary)]');
    // Mobile wraps to two lines; truncation only from md up.
    expect(sub.className).toContain('line-clamp-2');
    expect(sub.className).toContain('md:truncate');
    expect(name.className).toContain('line-clamp-2');
    expect(name.className).toContain('md:truncate');
    expect(sub).toHaveAttribute(
      'title', 'Content Marketing Specialist · Agent');
  });

  it('no title: meta alone fills the subline, never a blank line', () => {
    const { container } = render(
      <AgentNameTitle name="Ethan" meta="Cá nhân · 2 thành viên" />,
    );
    expect(screen.getByText('Cá nhân · 2 thành viên')).toBeTruthy();
    expect(container.querySelectorAll('[data-agent-title-line]'))
      .toHaveLength(1);
  });

  it('table + sublineTwoLines: role-led subline wraps ≤2 lines', () => {
    const role = 'Trưởng phòng vận hành hệ thống agent rất dài';
    render(
      <AgentNameTitle size="table" sublineTwoLines name="Hanah"
        title={role} meta="@muse-hanah · Chưa có mã"
        nameSuffix={<span>Hoạt động</span>} />,
    );
    expect(screen.getByText('Hanah').className)
      .toContain('text-[length:var(--text-title-sm)]');
    expect(screen.getByText('Hoạt động')).toBeTruthy();
    const sub = screen.getByText(`${role} · @muse-hanah · Chưa có mã`);
    expect(sub.className)
      .toContain('text-[length:var(--text-body-sm)]');
    expect(sub.className).toContain('line-clamp-2');
    // No md truncation: the role survives at desktop widths.
    expect(sub.className).not.toContain('md:truncate');
    expect(sub.className).not.toContain('md:line-clamp-1');
    expect(sub).toHaveAttribute(
      'title', `${role} · @muse-hanah · Chưa có mã`);
  });

  it('conversation row: title subline replaces kind/count preview', () => {
    render(
      <ConversationListItem title="Peter" time="21:32"
        agentTitle="Content Marketing Specialist"
        preview="Cá nhân · 2 thành viên" />,
    );
    expect(screen.getByText('Peter').className)
      .toContain('text-[length:var(--text-subheadline)]');
    expect(screen.getByText('Content Marketing Specialist'))
      .toBeTruthy();
    expect(screen.queryByText('Cá nhân · 2 thành viên')).toBeNull();
  });

  it('chat header: name heading, title subline, badge kept', () => {
    render(
      <ConversationHeader title="Peter" readOnly
        agentTitle="Content Marketing Specialist"
        subtitle="Cá nhân · 2 thành viên"
        railOpen={false} onOpenRail={() => undefined} />,
    );
    const heading = screen.getByRole('heading', { name: 'Peter' });
    expect(heading.className)
      .toContain('text-[length:var(--text-headline)]');
    expect(screen.getByText('Content Marketing Specialist').className)
      .toContain('text-[length:var(--text-caption1)]');
    expect(screen.queryByText('Cá nhân · 2 thành viên')).toBeNull();
    expect(screen.getByText('Chỉ xem')).toBeTruthy();
  });
});
