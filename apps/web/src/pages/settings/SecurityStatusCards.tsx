import { Badge } from '@/components/ui/badge';
import type { SystemSecurityStatus } from '@/lib/identity-api';

const cardCls =
  'rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-4)] shadow-[var(--shadow-xs)]';
const bodyCls =
  'text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]';
const titleCls =
  'text-[length:var(--text-subheadline)] leading-[var(--leading-subheadline)] font-semibold text-[var(--text-primary)]';

const FALLBACK_LABEL = {
  enabled: 'Đang bật',
  disabled: 'Đang tắt (còn khôi phục được)',
  'temporarily-reenabled': 'Đang bật tạm thời',
} as const;

/**
 * Read-only status cards for Bảo mật hệ thống (S3a/S3b): chốt
 * session policy only (no options beyond chốt) and the kv_
 * fallback state from env — no toggle, no recovery countdown.
 */
export function SecurityStatusCards({
  status,
}: {
  status: SystemSecurityStatus;
}) {
  const fallback = status.viewerFallback;
  return (
    <>
      <div className={cardCls}>
        <h3 className={titleCls}>Chính sách phiên</h3>
        <ul className={`mt-[var(--space-2)] flex flex-col gap-[var(--space-1)] ${bodyCls}`}>
          <li>
            Nhớ thiết bị / phiên đăng nhập: khoảng{' '}
            {status.sessionPolicy.rememberDeviceDays} ngày.
          </li>
          <li>
            TOTP bắt buộc với vai Chủ sở hữu và Quản trị, xác thực một lần cho
            mỗi phiên. Xem chat không cần nhập lại mã.
          </li>
          <li>
            Khóa mềm sau {status.sessionPolicy.idleLockMinutes} phút
            không hoạt động thật; thao tác nhạy cảm (kể cả xem Nhật ký)
            hỏi mã ngay tại chỗ, xác nhận dùng một lần trong{' '}
            {status.sessionPolicy.sensitiveConfirmationMinutes} phút.
          </li>
        </ul>
      </div>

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
    </>
  );
}
