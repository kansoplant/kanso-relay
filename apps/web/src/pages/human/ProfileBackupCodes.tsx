/**
 * One-time backup-code display (Settings S4): codes render
 * exactly once after regeneration/enrollment, with copy +
 * download and an explicit "saved" confirmation before the
 * panel can be dismissed. Codes are never stored client-side.
 */
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/input';

const bodyCls =
  'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]';

export function ProfileBackupCodes({
  backupCodes, onDone,
}: {
  backupCodes: string[];
  onDone: () => void;
}) {
  const [savedCodes, setSavedCodes] = useState(false);
  return (
    <div className="mt-[var(--space-3)] flex flex-col gap-[var(--space-3)]">
      <p role="status" className={bodyCls}>
        Mã dự phòng mới chỉ hiện một lần này. Mã cũ không còn
        dùng được. Lưu ở nơi an toàn ngoài thiết bị; mỗi mã
        dùng được một lần.
      </p>
      <ul
        aria-label="Mã dự phòng"
        className="grid grid-cols-2 gap-[var(--space-2)] rounded-[var(--radius-md)] bg-[var(--bg-subtle)] p-[var(--space-3)] font-mono text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]"
      >
        {backupCodes.map((backup) => (
          <li key={backup}>{backup}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-[var(--space-2)]">
        <Button
          type="button"
          variant="outline"
          onClick={() => void navigator.clipboard?.writeText(
            backupCodes.join('\n'))}
        >
          Sao chép mã dự phòng
        </Button>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            const blob = new Blob(
              [backupCodes.join('\n')], { type: 'text/plain' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = 'kanso-relay-backup-codes.txt';
            link.click();
            URL.revokeObjectURL(url);
          }}
        >
          Tải xuống
        </Button>
      </div>
      <label className="flex min-h-11 items-center gap-[var(--space-2)] text-[var(--text-primary)]">
        <Checkbox
          checked={savedCodes}
          onChange={(e) => setSavedCodes(e.target.checked)}
          aria-label="Đã lưu mã dự phòng"
        />
        Tôi đã lưu mã dự phòng
      </label>
      <Button
        type="button"
        disabled={!savedCodes}
        className="self-start"
        onClick={onDone}
      >
        Đã xong
      </Button>
    </div>
  );
}
