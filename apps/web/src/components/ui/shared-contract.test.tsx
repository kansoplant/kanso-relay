/**
 * S0 shared contract (Settings/Profile export): button/input/card/
 * badge/menu form, Vietnamese labels and >=4.5:1 text contrast.
 * Class-level assertions pin export values jsdom cannot lay out;
 * contrast is computed from the token hex values themselves.
 */
import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Button } from './button';
import { Badge } from './badge';
import { Card } from './card';
import { Input } from './input';
import { SettingsNav } from './settings-nav';
import { Switch } from './switch';
import { RemovableChip, ToggleChip } from './chip';
import { TableCard } from './table-cards';
import { ROLE_LABELS } from '@/lib/identity-api';
import tokensCss from '../../styles/tokens.css?raw';

function tokenHex(name: string): string {
  const match = tokensCss.match(new RegExp(`${name}:\\s*(#[0-9A-Fa-f]{6})`));
  if (!match) throw new Error(`token ${name} not found`);
  return match[1];
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const linear = channels.map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('S0 shared contract', () => {
  it('button: mobile pill / desktop radius 8, label-md, no shadow, 2px ring, coarse target', () => {
    render(<Button>Lưu</Button>);
    const button = screen.getByRole('button', { name: 'Lưu' });
    expect(button.className).toContain('rounded-[var(--radius-pill)]');
    expect(button.className).toContain('md:rounded-[var(--radius-sm)]');
    expect(button.className).toContain('active:scale-[0.98]');
    expect(button.className).toContain('text-[length:var(--text-label-md)]');
    expect(button.className).toContain('h-9');
    expect(button.className).toContain('focus-visible:ring-2');
    expect(button.className).toContain('coarse-touch-target');
    expect(button.className).toContain('shadow-[var(--shadow-sm)]');
    expect(button.className).toContain('md:shadow-none');
    expect(button.className).not.toContain('opacity-50');
  });

  it('button: ghost/link carry no mobile shadow; sm breathes on mobile', () => {
    render(<>
      <Button variant="ghost">Huỷ</Button>
      <Button variant="link">Xem</Button>
      <Button variant="outline" size="sm">Quản lý</Button>
    </>);
    expect(screen.getByRole('button', { name: 'Huỷ' }).className)
      .not.toContain('shadow');
    expect(screen.getByRole('button', { name: 'Xem' }).className)
      .not.toContain('shadow');
    const small = screen.getByRole('button', { name: 'Quản lý' });
    expect(small.className).toContain('px-3');
    expect(small.className).toContain('md:px-2');
    expect(small.className).toContain('shadow-[var(--shadow-sm)]');
  });

  it('destructive-outline is bordered error, not bare ghost text', () => {
    render(<Button variant="destructive-outline" size="sm">Thu hồi</Button>);
    const button = screen.getByRole('button', { name: 'Thu hồi' });
    expect(button.className).toContain('border');
    expect(button.className).toContain('text-[var(--status-error)]');
    expect(button.className).toContain('h-8');
  });

  it('input: radius 8, subtle, body-sm, 44 mobile / 40 desktop', () => {
    render(<Input aria-label="Tên" />);
    const input = screen.getByLabelText('Tên');
    expect(input.className).toContain('rounded-[var(--radius-sm)]');
    expect(input.className).toContain('bg-[var(--bg-subtle)]');
    expect(input.className).toContain('text-[length:var(--text-body-sm)]');
    expect(input.className).toContain('min-h-[var(--touch-target-min)]');
    expect(input.className).toContain('md:min-h-[var(--control-height-input)]');
    expect(input.className).not.toContain('opacity-50');
  });

  it('card radius 12 and badge radius 6 without border', () => {
    render(
      <Card>
        <Badge variant="warning">Chờ duyệt</Badge>
      </Card>,
    );
    expect(screen.getByText('Chờ duyệt').className)
      .toContain('rounded-[var(--radius-xs)]');
    expect(screen.getByText('Chờ duyệt').className).not.toContain('border');
    expect(screen.getByText('Chờ duyệt').parentElement?.className)
      .toContain('rounded-[var(--radius-md)]');
  });

  it('settings menu item: 32 desktop, gap 12, radius 8, label-md', () => {
    render(
      <SettingsNav
        items={[{ id: 'members', label: 'Thành viên' }]}
        activeId="members"
        onSelect={vi.fn()}
      />,
    );
    const item = screen.getByRole('button', { name: 'Thành viên' });
    expect(item.className).toContain('md:min-h-8');
    expect(item.className).toContain('gap-[var(--space-3)]');
    expect(item.className).toContain('rounded-[var(--radius-sm)]');
    expect(item.className).toContain('coarse-touch-target');
  });

  it('table card has no shadow; disabled switch track uses disabled bg', () => {
    render(
      <>
        <ul><TableCard>Thẻ</TableCard></ul>
        <Switch checked disabled onCheckedChange={vi.fn()} aria-label="Tắt" />
      </>,
    );
    expect(screen.getByText('Thẻ').className).not.toContain('shadow');
    const track = screen.getByRole('switch', { name: 'Tắt' }).firstElementChild;
    expect(track?.className).toContain('bg-[var(--state-disabled-bg)]');
    expect(track?.className).not.toContain('bg-[var(--action-primary)]');
  });


  it('disabled input/chips/settings-nav swap bg and text, never opacity', () => {
    render(
      <>
        <Input aria-label="Tên tắt" disabled />
        <ToggleChip pressed onPressedChange={vi.fn()} disabled>Đã chọn</ToggleChip>
        <RemovableChip removeLabel="Bỏ chọn Nhãn" onRemove={vi.fn()} disabled>
          Nhãn
        </RemovableChip>
        <SettingsNav
          items={[{ id: 'security', label: 'Bảo mật', disabled: true }]}
          activeId="members"
          onSelect={vi.fn()}
        />
      </>,
    );
    const disabledBg = 'disabled:bg-[var(--state-disabled-bg)]';
    const disabledText = 'disabled:text-[var(--state-disabled-text)]';
    for (const el of [
      screen.getByLabelText('Tên tắt'),
      screen.getByRole('button', { name: 'Đã chọn' }),
      screen.getByRole('button', { name: 'Bảo mật' }),
    ]) {
      expect(el.className).toContain(disabledBg);
      expect(el.className).toContain(disabledText);
      expect(el.className).not.toContain('opacity-50');
    }
    const removable = screen.getByText('Nhãn').parentElement;
    expect(removable?.className).toContain('bg-[var(--state-disabled-bg)]');
    expect(removable?.className).toContain('text-[var(--state-disabled-text)]');
    expect(removable?.className).not.toContain('bg-[var(--bg-selected)]');
  });

  it('role labels are Vietnamese', () => {
    expect(ROLE_LABELS).toEqual({
      owner: 'Chủ sở hữu',
      admin: 'Quản trị',
      participant: 'Thành viên',
      monitor: 'Chỉ xem',
    });
  });

  it('status, secondary and disabled text reach 4.5:1', () => {
    const pairs: Array<[string, string]> = [
      ['--status-success', '--status-success-bg'],
      ['--status-warning', '--status-warning-bg'],
      ['--status-error', '--status-error-bg'],
      ['--status-info', '--status-info-bg'],
      ['--status-offline', '--status-offline-bg'],
      ['--text-secondary', '--bg-surface'],
      ['--text-secondary', '--bg-subtle'],
      ['--text-secondary', '--action-disabled'],
      ['--text-primary', '--bg-selected'],
    ];
    for (const [fg, bg] of pairs) {
      expect(contrast(tokenHex(fg), tokenHex(bg)), `${fg} on ${bg}`)
        .toBeGreaterThanOrEqual(4.5);
    }
    expect(tokensCss).toContain('--focus-ring-width: 2px');
    expect(tokensCss).toContain('--text-badge: 12px');
    expect(tokensCss).toContain('--leading-badge: 14px');
  });
});
