import { useEffect, useRef, useState, type FormEvent } from 'react';
import { AccessibleDialog } from '@/components/AccessibleDialog';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';

export interface CreateAgentDialogProps {
  open: boolean;
  onClose: () => void;
  onCreate: (handle: string, displayName: string) => Promise<boolean>;
}

const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Create-agent dialog (S2). Handle is the stable slug identity. */
export function CreateAgentDialog({
  open, onClose, onCreate,
}: CreateAgentDialogProps) {
  const [handle, setHandle] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const handleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setHandle('');
      setDisplayName('');
      setError(null);
    }
  }, [open ]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const trimmed = handle.trim().toLowerCase();
    if (!HANDLE_RE.test(trimmed)) {
      setError(
        'Tên định danh chỉ gồm chữ thường, số, dấu - hoặc _, bắt đầu bằng chữ hoặc số, tối đa 64 ký tự.');
      handleRef.current?.focus();
      return;
    }
    if (displayName.trim().length > 128) {
      setError('Tên hiển thị tối đa 128 ký tự.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // Server errors surface on the page notice area and keep the
      // typed input here so the Owner can fix and retry.
      if (await onCreate(trimmed, displayName.trim())) onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <AccessibleDialog
      open={open}
      title="Tạo agent mới"
      description="Agent mới ở trạng thái đang hoạt động. Cấp mã truy cập trong màn chi tiết agent sau khi tạo."
      onClose={() => { if (!busy) onClose(); }}
      initialFocusRef={handleRef}
    >
      <form onSubmit={submit} className="flex flex-col gap-[var(--space-4)]">
        <FormField
          label="Tên định danh"
          required
          hint="Định danh ổn định dùng để nhắn tới agent, ví dụ muse-peter. Không đổi được sau khi tạo."
          error={error ?? undefined}
        >
          {(field) => (
            <Input
              {...field}
              ref={handleRef}
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              placeholder="muse-ten-agent"
              autoComplete="off"
            />
          )}
        </FormField>
        <FormField label="Tên hiển thị">
          {(field) => (
            <Input
              {...field}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Ví dụ: Peter — Content"
              autoComplete="off"
            />
          )}
        </FormField>
        <div className="flex flex-wrap justify-end gap-[var(--space-2)]">
          <Button
            type="button" variant="outline" disabled={busy}
            onClick={onClose}
          >
            Huỷ
          </Button>
          <Button type="submit" disabled={busy || handle.trim() === ''}>
            {busy ? 'Đang tạo…' : 'Tạo agent mới'}
          </Button>
        </div>
      </form>
    </AccessibleDialog>
  );
}
