import { createRef, useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Checkbox } from './input';
import { Select } from './select';
import { Switch } from './switch';
import { RemovableChip, ToggleChip } from './chip';
import { Textarea } from './textarea';
import { FormField } from './form-field';

describe('Select (native)', () => {
  it('keeps native attrs, optgroup, disabled option and onChange(event)', () => {
    const onChange = vi.fn();
    render(
      <label>
        Vai trò
        <Select name="role" required defaultValue="" onChange={onChange} placeholder="Chọn vai trò">
          <option value="all">Tất cả</option>
          <optgroup label="Quản trị">
            <option value="owner">Owner</option>
            <option value="admin" disabled>
              Admin
            </option>
          </optgroup>
        </Select>
      </label>,
    );
    const select = screen.getByLabelText(/Vai trò/);
    expect(select).toHaveAttribute('name', 'role');
    expect(select).toBeRequired();
    const placeholder = select.querySelector('option[value=""]');
    expect(placeholder).toBeDisabled();
    expect(placeholder).toHaveAttribute('hidden');
    expect(screen.getByRole('option', { name: 'Admin' })).toBeDisabled();
    expect(screen.getByRole('group', { name: 'Quản trị' })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: 'all' } });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].target.value).toBe('all');
  });

  it('uncontrolled placeholder (no defaultValue) starts empty, not on the first option', () => {
    render(
      <form>
        <Select aria-label="Vai trò mặc định" required placeholder="Chọn vai trò">
          <option value="owner">Owner</option>
          <option value="member">Member</option>
        </Select>
        <button type="reset">Đặt lại</button>
      </form>,
    );
    const select = screen.getByLabelText('Vai trò mặc định');
    expect(select).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Owner' })).not.toBe(
      (select as HTMLSelectElement).selectedOptions[0],
    );
    fireEvent.change(select, { target: { value: 'owner' } });
    expect(select).toHaveValue('owner');
    fireEvent.click(screen.getByRole('button', { name: 'Đặt lại' }));
    expect(select).toHaveValue('');
  });

  it('explicit value/defaultValue still win over the placeholder default', () => {
    const { unmount } = render(
      <Select aria-label="Vai trò chọn sẵn" placeholder="Chọn vai trò" defaultValue="member">
        <option value="owner">Owner</option>
        <option value="member">Member</option>
      </Select>,
    );
    expect(screen.getByLabelText('Vai trò chọn sẵn')).toHaveValue('member');
    unmount();
    render(
      <Select aria-label="Vai trò chọn sẵn" placeholder="Chọn vai trò" value="owner" onChange={() => {}}>
        <option value="owner">Owner</option>
        <option value="member">Member</option>
      </Select>,
    );
    expect(screen.getByLabelText('Vai trò chọn sẵn')).toHaveValue('owner');
  });

  it('loading disables the control and marks aria-busy', () => {
    render(
      <Select aria-label="Đang tải" loading defaultValue="a">
        <option value="a">A</option>
      </Select>,
    );
    const select = screen.getByLabelText('Đang tải');
    expect(select).toBeDisabled();
    expect(select).toHaveAttribute('aria-busy', 'true');
  });

  it('forwards the ref to the native element', () => {
    const ref = createRef<HTMLSelectElement>();
    render(
      <Select ref={ref} aria-label="Ref" defaultValue="a">
        <option value="a">A</option>
      </Select>,
    );
    expect(ref.current).toBe(screen.getByLabelText('Ref'));
  });
});

describe('Checkbox (reused, indeterminate)', () => {
  it('sets the DOM indeterminate property and aria-checked=mixed, ref intact', () => {
    const ref = createRef<HTMLInputElement>();
    const { rerender } = render(
      <Checkbox ref={ref} aria-label="Chọn tất cả hàng hiển thị" indeterminate checked={false} onChange={() => {}} />,
    );
    const box = screen.getByLabelText('Chọn tất cả hàng hiển thị') as HTMLInputElement;
    expect(ref.current).toBe(box);
    expect(box.indeterminate).toBe(true);
    expect(box).toHaveAttribute('aria-checked', 'mixed');
    rerender(
      <Checkbox ref={ref} aria-label="Chọn tất cả hàng hiển thị" checked onChange={() => {}} />,
    );
    expect(box.indeterminate).toBe(false);
    expect(box).not.toHaveAttribute('aria-checked');
    expect(box).toBeChecked();
  });

  it('keeps the onChange(event) contract', () => {
    const onChange = vi.fn();
    render(<Checkbox aria-label="Đồng ý" onChange={onChange} />);
    fireEvent.click(screen.getByLabelText('Đồng ý'));
    expect(onChange.mock.calls[0][0].target.checked).toBe(true);
  });
});

describe('Switch', () => {
  function Harness({ disabled = false }: { disabled?: boolean }) {
    const [checked, setChecked] = useState(false);
    return (
      <Switch checked={checked} onCheckedChange={setChecked} disabled={disabled}>
        Thông báo
      </Switch>
    );
  }

  it('is a type=button role=switch toggling aria-checked', () => {
    render(<Harness />);
    const toggle = screen.getByRole('switch', { name: 'Thông báo' });
    expect(toggle).toHaveAttribute('type', 'button');
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-checked', 'true');
  });

  it('disabled fires no event', () => {
    const onCheckedChange = vi.fn();
    render(
      <Switch checked={false} onCheckedChange={onCheckedChange} disabled aria-label="Tắt" />,
    );
    fireEvent.click(screen.getByRole('switch', { name: 'Tắt' }));
    expect(onCheckedChange).not.toHaveBeenCalled();
  });

  it('an htmlFor label activates it', () => {
    const onCheckedChange = vi.fn();
    render(
      <>
        <label htmlFor="notify-switch">Nhận thông báo</label>
        <Switch id="notify-switch" checked={false} onCheckedChange={onCheckedChange} />
      </>,
    );
    fireEvent.click(screen.getByText('Nhận thông báo'));
    expect(onCheckedChange).toHaveBeenCalledWith(true);
  });
});

describe('Chip', () => {
  it('toggle chip is one button with aria-pressed', () => {
    const onPressedChange = vi.fn();
    render(
      <ToggleChip pressed onPressedChange={onPressedChange}>
        Trực tiếp
      </ToggleChip>,
    );
    const chip = screen.getByRole('button', { name: 'Trực tiếp' });
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(chip);
    expect(onPressedChange).toHaveBeenCalledWith(false);
  });

  it('removable chip: label is not a button, remove is separate', () => {
    const onRemove = vi.fn();
    render(
      <RemovableChip removeLabel="Bỏ chọn Nhóm A" onRemove={onRemove}>
        Nhóm A
      </RemovableChip>,
    );
    expect(screen.queryByRole('button', { name: 'Nhóm A' })).not.toBeInTheDocument();
    const remove = screen.getByRole('button', { name: 'Bỏ chọn Nhóm A' });
    expect(remove.closest('button')).toBe(remove);
    fireEvent.click(remove);
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it('disabled chips fire nothing', () => {
    const onPressedChange = vi.fn();
    const onRemove = vi.fn();
    render(
      <>
        <ToggleChip pressed={false} onPressedChange={onPressedChange} disabled>
          Nhóm
        </ToggleChip>
        <RemovableChip removeLabel="Bỏ chọn B" onRemove={onRemove} disabled>
          B
        </RemovableChip>
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Nhóm' }));
    fireEvent.click(screen.getByRole('button', { name: 'Bỏ chọn B' }));
    expect(onPressedChange).not.toHaveBeenCalled();
    expect(onRemove).not.toHaveBeenCalled();
  });
});

describe('Textarea', () => {
  it('counts characters only with a real maxLength (uncontrolled)', () => {
    render(<Textarea aria-label="Ghi chú" maxLength={10} defaultValue="abc" />);
    expect(screen.getByText('3/10')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Ghi chú'), { target: { value: 'abcde' } });
    expect(screen.getByText('5/10')).toBeInTheDocument();
  });

  it('counter follows a form reset back to defaultValue', async () => {
    render(
      <form>
        <Textarea aria-label="Ghi chú reset" maxLength={10} defaultValue="abc" />
        <button type="reset">Đặt lại</button>
      </form>,
    );
    fireEvent.change(screen.getByLabelText('Ghi chú reset'), { target: { value: 'abcde' } });
    expect(screen.getByText('5/10')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Đặt lại' }));
    await act(async () => {});
    expect(screen.getByLabelText('Ghi chú reset')).toHaveValue('abc');
    expect(screen.getByText('3/10')).toBeInTheDocument();
  });

  it('no count without maxLength; controlled value drives the count', () => {
    const { rerender } = render(<Textarea aria-label="Mô tả" value="hi" onChange={() => {}} />);
    expect(screen.queryByText(/^\d+\/\d+$/)).not.toBeInTheDocument();
    rerender(<Textarea aria-label="Mô tả" value="hello" maxLength={20} onChange={() => {}} />);
    expect(screen.getByText('5/20')).toBeInTheDocument();
  });
});

describe('FormField', () => {
  it('wires label, hint, error, aria-describedby/invalid and required', () => {
    render(
      <FormField label="Email" hint="Dùng để đăng nhập" error="Email không hợp lệ" required>
        {(field) => <input {...field} type="email" />}
      </FormField>,
    );
    const control = screen.getByLabelText(/Email/);
    expect(control).toBeRequired();
    expect(control).toHaveAttribute('aria-invalid', 'true');
    const describedBy = control.getAttribute('aria-describedby')?.split(' ') ?? [];
    expect(describedBy).toHaveLength(2);
    expect(document.getElementById(describedBy[0])).toHaveTextContent('Dùng để đăng nhập');
    expect(document.getElementById(describedBy[1])).toHaveTextContent('Email không hợp lệ');
    expect(screen.getByRole('alert')).toHaveTextContent('Email không hợp lệ');
  });

  it('without error there is no aria-invalid; ids are unique per field', () => {
    render(
      <>
        <FormField label="Tên">{(field) => <input {...field} />}</FormField>
        <FormField label="Họ">{(field) => <input {...field} />}</FormField>
      </>,
    );
    const first = screen.getByLabelText('Tên');
    const second = screen.getByLabelText('Họ');
    expect(first).not.toHaveAttribute('aria-invalid');
    expect(first).not.toHaveAttribute('aria-describedby');
    expect(first.id).not.toBe(second.id);
    expect(first.id).not.toContain(':');
  });
});
