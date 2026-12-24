import { Badge } from '@/components/ui/badge';
import type { SystemSecurityStatus } from '@/lib/identity-api';

const cardCls =
  'rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)] lg:p-[var(--space-6)]';
const bodyCls =
  'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]';
const titleCls =
  'text-[length:var(--text-title-sm)] leading-[var(--leading-title-sm)] font-semibold text-[var(--text-primary)]';
const rowCls =
  'flex min-w-0 flex-wrap items-baseline justify-between gap-x-[var(--space-4)] gap-y-[var(--space-1)] px-[var(--space-4)] py-[var(--space-3)]';
const labelCls =
  'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] font-medium text-[var(--text-primary)]';
const valueCls =
  'text-[length:var(--text-body-sm)] leading-[var(--leading-body-sm)] text-[var(--text-secondary)]';

const FALLBACK_LABEL = {
  enabled: 'Đang bật',
  disabled: 'Đang tắt (còn khôi phục được)',
  'temporarily-reenabled': 'Đang bật tạm thời',
} as const;

/**
 * Read-only status cards for Bảo mật hệ thống (visual S3,
 * plan mục 3): radius-12 cards, label–value divider rows,
 * no editable selects and no kv_ toggle — the backend is
 * read-only, so capabilities without a backend stay hidden
 * instead of becoming dead controls. Order on the page is
 * allowlist → fallback → session policy (export order).
 */
export function FallbackCard({
  status,
}: {
  status: SystemSecurityStatus;
}) {
  const fallback = status.viewerFallback;
  return (
    <div className={cardCls}>
      <div className="flex flex-wrap items-center gap-[var(--space-2)]">
        <h3 className={titleCls}>Mã dự phòng Monitor (kv_)</h3>
        <Badge variant={fallback.enabled ? 'warning' : 'success'} dot>
          {FALLBACK_LABEL[fallback.state]}
        </Badge>
      </div>
      <p className={`mt-[var(--space-2)] ${bodyCls}`}>
        {fallback.state === 'enabled' &&
          'Mã dự phòng kv_ đang được máy chủ chấp nhận để xem Monitor.'}
        {fallback.state === 'disabled' &&
          'Máy chủ đang từ chối mã dự phòng kv_. Mã và quyền xem chưa bị thu hồi, bật lại là dùng tiếp được.'}
        {fallback.state === 'temporarily-reenabled' &&
          `Mã dự phòng kv_ đang được bật tạm thời tới ${fallback.reenableUntil
            ? new Date(fallback.reenableUntil).toLocaleString('vi-VN')
            : 'thời điểm đã cấu hình'}, sau đó máy chủ tự tắt lại.`}
      </p>
      <p className={`mt-[var(--space-1)] ${bodyCls}`}>
        Trạng thái này chỉ để xem. Thay đổi đi theo quy trình vận hành
        và duyệt triển khai riêng, không đổi tại đây.
      </p>
    </div>
  );
}

export function SessionPolicyCard({
  status,
}: {
  status: SystemSecurityStatus;
}) {
  const policy = status.sessionPolicy;
  const rows: Array<{ label: string; value: string }> = [
    {
      label: 'Nhớ thiết bị / phiên đăng nhập',
      value: `khoảng ${policy.rememberDeviceDays} ngày`,
    },
    {
      label: 'Xác thực hai lớp (TOTP)',
      value: 'TOTP bắt buộc với vai Chủ sở hữu và Quản trị, một lần mỗi phiên',
    },
    {
      label: 'Khóa mềm khi không hoạt động',
      value: `${policy.idleLockMinutes} phút không hoạt động thật`,
    },
    {
      label: 'Xác nhận thao tác nhạy cảm',
      value:
        `Hỏi mã ngay tại chỗ, dùng một lần trong ` +
        `${policy.sensitiveConfirmationMinutes} phút`,
    },
  ];
  return (
    <div className={cardCls}>
      <h3 className={titleCls}>Chính sách phiên &amp; xác thực hai lớp</h3>
      <p className={`mt-[var(--space-1)] ${bodyCls}`}>
        Xem chat không cần nhập lại mã; thao tác nhạy cảm (kể cả xem
        Nhật ký) hỏi mã ngay tại chỗ. Chính sách này chỉ để xem.
      </p>
      <ul className="mt-[var(--space-3)] divide-y divide-[var(--border-default)] rounded-[var(--radius-md)] border border-[var(--border-default)]">
        {rows.map((row) => (
          <li key={row.label} className={rowCls}>
            <span className={labelCls}>{row.label}</span>
            <span className={valueCls}>{row.value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
