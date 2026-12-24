import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { AccessibleDialog } from '@/components/AccessibleDialog';

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  /** Called when the user confirms. May be async; the dialog shows a busy state while pending. */
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
}

/**
 * Confirmation dialog for dangerous actions (revoke, rotate, delete).
 * Built on AccessibleDialog: focus trap, Escape/backdrop close, and
 * focus returns to the opener.
 */
export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  if (!open) return null;

  const handleConfirm = async () => {
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };

  return (
    <AccessibleDialog open={open} title={title} description={description} onClose={onCancel}>
      <div className="flex flex-wrap justify-end gap-[var(--space-2)]">
        <Button variant="outline" onClick={onCancel} disabled={busy}>
          Cancel
        </Button>
        <Button variant="destructive" onClick={handleConfirm} disabled={busy}>
          {busy ? 'Đang xử lý…' : confirmLabel}
        </Button>
      </div>
    </AccessibleDialog>
  );
}
