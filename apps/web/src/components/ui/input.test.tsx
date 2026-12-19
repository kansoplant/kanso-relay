import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PasswordInput } from './input';

describe('PasswordInput', () => {
  it('toggles visibility with aria-pressed and label swap', () => {
    render(<PasswordInput aria-label="Mật khẩu" name="password" defaultValue="secret123" />);
    const field = screen.getByLabelText('Mật khẩu');
    expect(field).toHaveAttribute('type', 'password');
    expect(field).toHaveAttribute('name', 'password');
    const toggle = screen.getByRole('button', { name: 'Hiện mật khẩu' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle);
    expect(field).toHaveAttribute('type', 'text');
    expect(screen.getByRole('button', { name: 'Ẩn mật khẩu' }))
      .toHaveAttribute('aria-pressed', 'true');
  });

  it('disabled disables the toggle too — value cannot be revealed', () => {
    render(
      <PasswordInput aria-label="Mật khẩu" defaultValue="secret123" disabled />,
    );
    const field = screen.getByLabelText('Mật khẩu');
    const toggle = screen.getByRole('button', { name: 'Hiện mật khẩu' });
    expect(field).toBeDisabled();
    expect(toggle).toBeDisabled();
    fireEvent.click(toggle);
    fireEvent.keyDown(toggle, { key: 'Enter' });
    expect(field).toHaveAttribute('type', 'password');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
  });
});
