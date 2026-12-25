/**
 * Settings frame (S1): desktop menu column, mobile menu list +
 * back button, only permitted/built menus render.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { IdentityApi } from '@/lib/identity-api';
import { SettingsFrame } from './SettingsFrame';

function fakeApi(): IdentityApi {
  return {
    listMembers: vi.fn(async () => ({
      members: [{
        id: 'u1', name: 'Owner One', email: 'owner@example.com',
        role: 'owner' as const, joinedAt: '2026-12-01T00:00:00Z',
        isSelf: true,
      }],
      currentRole: 'owner' as const, organizationName: 'KANSO',
    })),
    listInvites: vi.fn(async () => []),
    listSettingsAgents: vi.fn(async () => ({
      data: [], total: 0, limit: 50, offset: 0,
    })),
  } as unknown as IdentityApi;
}

describe('SettingsFrame', () => {
  it('desktop column shows only built menus; members content renders', async () => {
    const onSelect = vi.fn();
    render(
      <SettingsFrame role="owner" api={fakeApi()} section="members"
        onSelectSection={onSelect} onBackToMenu={vi.fn()} />,
    );
    expect(screen.getByRole('heading', { name: 'Cài đặt tổ chức' }))
      .toBeInTheDocument();
    const menu = screen.getByRole('button', { name: 'Thành viên' });
    expect(menu).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('button', { name: 'Agent và mã' }))
      .toBeInTheDocument();
    for (const label of ['Bảo mật hệ thống', 'Nhật ký kiểm toán']) {
      expect(screen.getByRole('button', { name: label }))
        .toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: 'Thương hiệu' }))
      .not.toBeInTheDocument();
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
    fireEvent.click(menu);
    expect(onSelect).toHaveBeenCalledWith('members');
  });

  it('mobile menu list (section null) selects a section', () => {
    const onSelect = vi.fn();
    render(
      <SettingsFrame role="admin" api={fakeApi()} section={null}
        onSelectSection={onSelect} onBackToMenu={vi.fn()} />,
    );
    expect(screen.getAllByRole('heading', { name: 'Cài đặt tổ chức' })
      .length).toBeGreaterThan(0);
    // Mobile grouped card: group label + description + chevron row.
    expect(screen.getByRole('heading', { name: 'Tổ chức & quản trị' }))
      .toBeInTheDocument();
    expect(screen.getByText(
      'Thành viên, lời mời và quyền xem hội thoại')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Thành viên' });
    fireEvent.click(buttons[buttons.length - 1]);
    expect(onSelect).toHaveBeenCalledWith('members');
  });

  it('admin never sees the agents menu; owner agents section renders', async () => {
    const { unmount } = render(
      <SettingsFrame role="admin" api={fakeApi()} section="members"
        onSelectSection={vi.fn()} onBackToMenu={vi.fn()} />,
    );
    expect(screen.queryByRole('button', { name: 'Agent và mã' }))
      .not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Bảo mật hệ thống' }))
      .not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Nhật ký kiểm toán' }))
      .toBeInTheDocument();
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
    unmount();
    render(
      <SettingsFrame role="owner" api={fakeApi()} section="agents"
        onSelectSection={vi.fn()} onBackToMenu={vi.fn()} />,
    );
    expect(await screen.findByRole('heading', { name: 'Agent và mã' }))
      .toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Agent và mã' }))
      .toHaveAttribute('aria-current', 'page');
  });

  it('mobile profile card + desktop menu column geometry', () => {
    const onOpenProfile = vi.fn();
    const { container } = render(
      <SettingsFrame role="owner" api={fakeApi()} section={null}
        onSelectSection={vi.fn()} onBackToMenu={vi.fn()}
        profileName="Owner One" profileEmail="owner@example.com"
        profileRoleLabel="Chủ sở hữu" onOpenProfile={onOpenProfile} />,
    );
    const card = screen.getByRole('button', { name: 'Hồ sơ cá nhân' });
    expect(card.textContent).toContain('Owner One');
    expect(card.textContent).toContain('Chủ sở hữu');
    expect(card.textContent).toContain('owner@example.com');
    expect(card.className).toContain('rounded-[var(--radius-md)]');
    expect(card.className).toContain('p-4');
    fireEvent.click(card);
    expect(onOpenProfile).toHaveBeenCalledOnce();
    // Desktop: 240px column, no raw route footer, no fake counts.
    const aside = container.querySelector('aside');
    expect(aside?.className).toContain('w-60');
    expect(aside?.className).toContain('p-4');
    expect(aside?.textContent).not.toContain('/settings/');
    expect(container.textContent).not.toContain('Dữ liệu mô phỏng');
  });

  it('content is max-w1600 left-aligned (wide desktop, no large right gap)', async () => {
    const { container } = render(
      <SettingsFrame role="owner" api={fakeApi()} section="members"
        onSelectSection={vi.fn()} onBackToMenu={vi.fn()} />,
    );
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
    const wide = container.querySelector('.max-w-\\[1600px\\]');
    expect(wide).not.toBeNull();
    expect(wide?.className).not.toContain('mx-auto');
  });

  it('content screen back button returns to the menu', async () => {
    const onBack = vi.fn();
    render(
      <SettingsFrame role="owner" api={fakeApi()} section="members"
        onSelectSection={vi.fn()} onBackToMenu={onBack} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Quay lại danh sách Cài đặt' }));
    expect(onBack).toHaveBeenCalledOnce();
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
  });
});
