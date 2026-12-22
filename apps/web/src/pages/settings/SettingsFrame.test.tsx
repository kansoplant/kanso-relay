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
  } as unknown as IdentityApi;
}

describe('SettingsFrame', () => {
  it('desktop column shows only built menus; members content renders', async () => {
    const onSelect = vi.fn();
    render(
      <SettingsFrame role="owner" api={fakeApi()} section="members"
        onSelectSection={onSelect} onBackToMenu={vi.fn()} />,
    );
    expect(screen.getByRole('heading', { name: 'Cài đặt' }))
      .toBeInTheDocument();
    const menu = screen.getByRole('button', { name: 'Thành viên' });
    expect(menu).toHaveAttribute('aria-current', 'page');
    for (const label of ['Agent và mã', 'Thương hiệu',
      'Bảo mật hệ thống', 'Nhật ký kiểm toán']) {
      expect(screen.queryByRole('button', { name: label }))
        .not.toBeInTheDocument();
    }
    expect(await screen.findByText('Owner One')).toBeInTheDocument();
    fireEvent.click(menu);
    expect(onSelect).toHaveBeenCalledWith('members');
  });

  it('mobile menu list (section null) selects a section', () => {
    const onSelect = vi.fn();
    render(
      <SettingsFrame role="admin" api={fakeApi()} section={null}
        onSelectSection={onSelect} onBackToMenu={vi.fn()} />,
    );
    expect(screen.getByRole('heading', { name: 'Quản trị tổ chức' }))
      .toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Thành viên' });
    fireEvent.click(buttons[buttons.length - 1]);
    expect(onSelect).toHaveBeenCalledWith('members');
  });

  it('content screen back button returns to the menu', async () => {
    const onBack = vi.fn();
    render(
      <SettingsFrame role="owner" api={fakeApi()} section="members"
        onSelectSection={vi.fn()} onBackToMenu={onBack} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Quay lại danh sách Cài đặt' }));
    expect(onBack).toHaveBeenCalledOnce();
    expect(await screen.findByText('Owner One')).toBeInTheDocument();
  });
});
