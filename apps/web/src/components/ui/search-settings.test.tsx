import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SearchInput } from './search-input';
import { SettingsNav } from './settings-nav';
import { AccessibleDialog } from '../AccessibleDialog';

function SearchHarness(props: {
  disabled?: boolean; hideLabel?: boolean; trailing?: boolean;
}) {
  const [value, setValue] = useState('relay');
  return (
    <SearchInput
      label="Tìm hội thoại"
      value={value}
      onValueChange={setValue}
      disabled={props.disabled}
      hideLabel={props.hideLabel}
      trailingAction={props.trailing ? (
        <button type="button" aria-label="Phạm vi tìm kiếm"
          className="grid size-9 place-items-center" />
      ) : undefined}
    />
  );
}

describe('SearchInput', () => {
  it('labelled type=search; typing reports onValueChange', () => {
    render(<SearchHarness />);
    const input = screen.getByLabelText('Tìm hội thoại');
    expect(input).toHaveAttribute('type', 'search');
    // S0: shared default is the export input form everywhere
    // (subtle, radius 8); focus moves to surface.
    expect(input.className).toContain('min-h-[var(--touch-target-min)]');
    expect(input.className).toContain('bg-[var(--bg-subtle)]');
    expect(input.className).toContain('focus:bg-[var(--bg-surface)]');
    expect(input.className).toContain('rounded-[var(--radius-sm)]');
    fireEvent.change(input, { target: { value: 'kanso' } });
    expect(input).toHaveValue('kanso');
  });

  it('clear button is type=button, clears and refocuses the input', () => {
    render(<SearchHarness />);
    const clear = screen.getByRole('button', { name: 'Xoá tìm kiếm' });
    expect(clear).toHaveAttribute('type', 'button');
    fireEvent.click(clear);
    const input = screen.getByLabelText('Tìm hội thoại');
    expect(input).toHaveValue('');
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole('button', { name: 'Xoá tìm kiếm' })).not.toBeInTheDocument();
  });

  it('trailing action sits inside the field; clear shifts left of it', () => {
    render(<SearchHarness trailing />);
    const input = screen.getByLabelText('Tìm hội thoại');
    const clear = screen.getByRole('button', { name: 'Xoá tìm kiếm' });
    const trailing = screen.getByRole('button',
      { name: 'Phạm vi tìm kiếm' });
    // Both actions live inside the field's own relative box,
    // trailing anchored at the right edge, clear to its left,
    // with right padding keeping typed text clear of both.
    expect(input.parentElement).toContainElement(clear);
    expect(input.parentElement).toContainElement(trailing);
    expect(trailing.parentElement?.className)
      .toContain('right-[var(--space-1)]');
    expect(clear.className)
      .toContain('right-[calc(2.25rem+var(--space-2))]');
    expect(input.className).toContain(
      'pr-[calc(var(--touch-target-min)+2.25rem+var(--space-3))]');
    // Clearing keeps the trailing action and refocuses.
    fireEvent.click(clear);
    expect(input).toHaveValue('');
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole('button', { name: 'Phạm vi tìm kiếm' }))
      .toBeInTheDocument();
    expect(input.className)
      .toContain('pr-[calc(2.25rem+var(--space-2))]');
  });

  it('Escape clears, but never mid-IME-composition', () => {
    render(<SearchHarness />);
    const input = screen.getByLabelText('Tìm hội thoại');
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('relay');
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(input).toHaveValue('relay');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('');
  });

  it('Escape that clears does not bubble to a parent dialog handler', () => {
    const onParentKeyDown = vi.fn();
    render(
      <div onKeyDown={onParentKeyDown}>
        <SearchHarness />
      </div>,
    );
    fireEvent.keyDown(screen.getByLabelText('Tìm hội thoại'), { key: 'Escape' });
    expect(onParentKeyDown).not.toHaveBeenCalled();
  });

  it('inside AccessibleDialog, first Escape clears the query, second closes', () => {
    function SearchDialogHarness() {
      const [open, setOpen] = useState(true);
      const [value, setValue] = useState('relay');
      if (!open) return <p>Đã đóng</p>;
      return (
        <AccessibleDialog open title="Tìm kiếm" onClose={() => setOpen(false)}>
          <SearchInput label="Tìm trong hộp thoại" value={value} onValueChange={setValue} />
        </AccessibleDialog>
      );
    }
    render(<SearchDialogHarness />);
    const input = screen.getByLabelText('Tìm trong hộp thoại');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Đã đóng')).toBeInTheDocument();
  });

  it('inside AccessibleDialog, Escape mid-IME-composition neither clears nor closes', () => {
    function SearchDialogHarness() {
      const [open, setOpen] = useState(true);
      const [value, setValue] = useState('relay');
      if (!open) return <p>Đã đóng</p>;
      return (
        <AccessibleDialog open title="Tìm kiếm" onClose={() => setOpen(false)}>
          <SearchInput label="Tìm trong hộp thoại" value={value} onValueChange={setValue} />
        </AccessibleDialog>
      );
    }
    render(<SearchDialogHarness />);
    const input = screen.getByLabelText('Tìm trong hộp thoại');
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('relay');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(input).toHaveValue('relay');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('Enter is not intercepted (native form submit stays with the screen)', () => {
    const onSubmit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <SearchHarness />
      </form>,
    );
    const input = screen.getByLabelText('Tìm hội thoại');
    const notPrevented = fireEvent.keyDown(input, { key: 'Enter' });
    expect(notPrevented).toBe(true);
    expect(input).toHaveValue('relay');
  });

  it('disabled shows no clear button; hideLabel keeps the accessible name', () => {
    render(<SearchHarness disabled hideLabel />);
    expect(screen.getByLabelText('Tìm hội thoại')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Xoá tìm kiếm' })).not.toBeInTheDocument();
  });
});

describe('SettingsNav (presentational)', () => {
  const items = [
    { id: 'profile', label: 'Hồ sơ' },
    { id: 'members', label: 'Thành viên', badge: 3, badgeLabel: '3 lời mời đang chờ' },
    { id: 'brand', label: 'Thương hiệu', badge: 0 },
    { id: 'audit', label: 'Nhật ký', disabled: true },
  ];

  it('marks the active item aria-current=page and reports selection', () => {
    const onSelect = vi.fn();
    render(<SettingsNav items={items} activeId="members" onSelect={onSelect} />);
    expect(screen.getByRole('navigation', { name: 'Cài đặt' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Thành viên/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('button', { name: 'Hồ sơ' })).not.toHaveAttribute('aria-current');
    fireEvent.click(screen.getByRole('button', { name: 'Hồ sơ' }));
    expect(onSelect).toHaveBeenCalledWith('profile');
  });

  it('badge renders when defined (including 0), absent when undefined', () => {
    render(<SettingsNav items={items} activeId="profile" onSelect={() => {}} />);
    expect(screen.getByRole('button', { name: /3 lời mời đang chờ/ })).toHaveTextContent('3');
    expect(screen.getByRole('button', { name: /Thương hiệu/ })).toHaveTextContent('0');
    expect(screen.getByRole('button', { name: 'Hồ sơ' })).not.toHaveTextContent(/\d/);
  });

  it('disabled item fires nothing and no link/hash navigation exists', () => {
    const onSelect = vi.fn();
    render(<SettingsNav items={items} activeId="profile" onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Nhật ký' }));
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });
});
