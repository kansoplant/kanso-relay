import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AccessibleDialog } from './AccessibleDialog';
import { ConfirmDialog } from './ConfirmDialog';

/**
 * Dialog contract: confirm 448 / form 512 / detail 672, title
 * 17/22 with ruled header; centred modal on sm+, bottom sheet
 * sliding up below sm (Owner 2026-12-25 — no slide-over);
 * Escape closes only the topmost nested dialog, focus returns
 * to the opener.
 */
function Harness({ size }: { size?: 'md' | 'form' | 'lg' }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>Mở</button>
      <AccessibleDialog
        open={open} title="Tiêu đề" size={size}
        onClose={() => setOpen(false)}
      >
        <button type="button">Trong hộp</button>
      </AccessibleDialog>
    </>
  );
}

describe('AccessibleDialog', () => {
  it('form dialog is max-w512 radius 12, title 17/22, ruled header', async () => {
    render(<Harness size="form" />);
    const opener = screen.getByRole('button', { name: 'Mở' });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole('dialog', { name: 'Tiêu đề' });
    expect(dialog.className).toContain('max-w-[512px]');
    expect(dialog.className).toContain('sm:rounded-[var(--radius-md)]');
    const title = screen.getByRole('heading', { name: 'Tiêu đề' });
    expect(title.className).toContain('text-[length:var(--text-title-md)]');
    expect(title.closest('div')?.parentElement?.className)
      .toContain('border-b');
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });

  it('detail dialog is a bottom sheet below sm, centred modal on sm+', async () => {
    render(<Harness size="lg" />);
    fireEvent.click(screen.getByRole('button', { name: 'Mở' }));
    const dialog = await screen.findByRole('dialog', { name: 'Tiêu đề' });
    expect(dialog.className).toContain('max-w-[672px]');
    expect(dialog.className).toContain('max-h-[92dvh]');
    expect(dialog.className).toContain('rounded-t-[var(--radius-lg)]');
    expect(dialog.className).toContain('animate-[dialog-sheet-in_');
    expect(dialog.className).toContain('sm:animate-[dialog-modal-in_');
    expect(dialog.className).not.toContain('sm:h-full');
    const backdrop = dialog.parentElement;
    expect(backdrop?.className).toContain('items-end');
    expect(backdrop?.className).toContain('sm:items-center');
    expect(backdrop?.className).not.toContain('sm:justify-end');
  });

  it('Escape closes only the topmost nested dialog', async () => {
    function Nested() {
      const [detail, setDetail] = useState(true);
      const [confirm, setConfirm] = useState(false);
      return (
        <AccessibleDialog open={detail} title="Chi tiết" size="lg"
          onClose={() => setDetail(false)}>
          <button type="button" onClick={() => setConfirm(true)}>
            Thu hồi
          </button>
          <ConfirmDialog
            open={confirm} title="Thu hồi mã này?"
            description="Mất kết nối ngay." confirmLabel="Thu hồi mã"
            onConfirm={async () => undefined}
            onCancel={() => setConfirm(false)}
          />
        </AccessibleDialog>
      );
    }
    render(<Nested />);
    fireEvent.click(screen.getByRole('button', { name: 'Thu hồi' }));
    expect(await screen.findByRole('dialog',
      { name: 'Thu hồi mã này?' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog',
      { name: 'Thu hồi mã này?' })).not.toBeInTheDocument());
    expect(screen.getByRole('dialog', { name: 'Chi tiết' }))
      .toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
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
