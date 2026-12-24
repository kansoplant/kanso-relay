import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AccessibleDialog } from './AccessibleDialog';
import { ConfirmDialog } from './ConfirmDialog';

/**
 * Dialog contract (visual S2): confirm 448 / form 512 radius 12
 * title 17/22 with ruled header, drawer right max-w448
 * full-height (bottom sheet classes on phones), Escape closes,
 * focus returns to the opener.
 */
function Harness({ variant, size }: {
  variant?: 'modal' | 'drawer';
  size?: 'md' | 'form' | 'lg';
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Mở</button>
      <AccessibleDialog
        open={open} title="Tiêu đề" variant={variant} size={size}
        onClose={() => setOpen(false)}
      >
        <button type="button">Trong hộp</button>
      </AccessibleDialog>
    </>
  );
}

describe('AccessibleDialog (visual S2)', () => {
  it('form dialog is max-w512 radius 12, title 17/22, ruled header', async () => {
    render(<Harness size="form" />);
    const opener = screen.getByRole('button', { name: 'Mở' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog', { name: 'Tiêu đề' });
    expect(dialog.className).toContain('max-w-[512px]');
    expect(dialog.className).toContain('rounded-[var(--radius-md)]');
    const title = screen.getByRole('heading', { name: 'Tiêu đề' });
    expect(title.className).toContain('text-[length:var(--text-title-md)]');
    expect(title.closest('div')?.parentElement?.className)
      .toContain('border-b');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });

  it('drawer is max-w448 full-height on sm+, bottom sheet below', async () => {
    render(<Harness variant="drawer" />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở' }));
    const dialog = await screen.findByRole('dialog', { name: 'Tiêu đề' });
    expect(dialog.className).toContain('max-w-[448px]');
    expect(dialog.className).toContain('sm:h-full');
    expect(dialog.className).toContain('max-h-[92dvh]');
    expect(dialog.className).toContain('rounded-t-[var(--radius-md)]');
  });

  it('confirm dialog is 448 with Hủy + error confirm button', async () => {
    const onConfirm = vi.fn(async () => undefined);
    render(
      <ConfirmDialog
        open title="Thu hồi mã này?" description="Mất kết nối ngay."
        confirmLabel="Thu hồi mã" onConfirm={onConfirm}
        onCancel={() => undefined}
      />,
    );
    const dialog = await screen.findByRole('dialog', { name: 'Thu hồi mã này?' });
    expect(dialog.className).toContain('max-w-[448px]');
    expect(screen.getByRole('button', { name: 'Hủy' })).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: 'Thu hồi mã' });
    expect(confirm.className).toContain('bg-destructive');
    fireEvent.click(confirm);
    await waitFor(() => expect(onConfirm).toHaveBeenCalledOnce());
  });
});
