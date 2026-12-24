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
 * Confirmation dialog for dangerous actions (revoke, rotate,
 * delete): modal max-w448 radius 12, title 17/22, error confirm
 * button (Settings visual S2, plan mục 2). Built on
 * AccessibleDialog: focus trap, Escape/backdrop close, and focus
 * returns to the opener.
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
    <AccessibleDialog open={open} title={title} onClose={onCancel} structured>
      <p className="overflow-y-auto p-[var(--space-5)] text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]">
        {description}
      </p>
      <div className="flex shrink-0 flex-wrap justify-end gap-[var(--space-2)] border-t border-[var(--border-default)] px-[var(--space-5)] py-[var(--space-4)]">
        <Button variant="outline" onClick={onCancel} disabled={busy}>
          Hủy
        </Button>
        <Button variant="destructive" onClick={handleConfirm} disabled={busy}>
          {busy ? 'Đang xử lý…' : confirmLabel}
        </Button>
      </div>
    </AccessibleDialog>
  );
}
