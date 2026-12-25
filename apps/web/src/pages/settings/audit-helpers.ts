import type { SettingsAuditEntry } from '@/lib/identity-api';
import { matchesSearch } from './visual-helpers';

/**
 * Pure presentation helpers for Settings > Nhật ký kiểm toán
 * (visual S3, plan v0.6 mục 4). No API, no state: the hook
 * owns fetching, the component only renders.
 *
 * Date filtering is half-open [local day start, next local day
 * start) converted to UTC: `from` inclusive, `to` exclusive
 * on the server (created_at < to). There is no 23:59:59.999
 * end-of-day anywhere — the next local midnight is the bound,
 * which also keeps DST days (23h/25h) exact because the Date
 * constructor resolves local midnights in the device zone.
 */

export type AuditPreset = 'today' | '7d' | '30d';

export const AUDIT_PRESETS: Array<{ value: AuditPreset; label: string }> = [
  { value: 'today', label: 'Hôm nay' },
  { value: '7d', label: '7 ngày qua' },
  { value: '30d', label: '30 ngày qua' },
];

const PRESET_DAYS: Record<AuditPreset, number> = {
  today: 1, '7d': 7, '30d': 30,
};

/** Local midnight `daysAgo` days before `now`'s local day. */
function localDayStart(now: Date, daysAgo: number): Date {
  return new Date(
    now.getFullYear(), now.getMonth(), now.getDate() - daysAgo,
  );
}

/**
 * Half-open UTC range for a preset: [start of the first local
 * day, start of tomorrow local). "7 ngày" covers today plus
 * the 6 local days before it; "30 ngày" today plus 29.
 */
export function auditPresetRange(
  preset: AuditPreset, now: Date = new Date(),
): { from: string; to: string } {
  const days = PRESET_DAYS[preset];
  return {
    from: localDayStart(now, days - 1).toISOString(),
    to: localDayStart(now, -1).toISOString(),
  };
}

/**
 * Vietnamese labels for known audit action codes. A code with
 * no label renders raw (plan mục 4) — never hidden, never
 * blank, never an invented label.
 */
const ACTION_LABELS: Record<string, string> = {
  'allowlist.add': 'Thêm dòng danh sách cho phép',
  'allowlist.remove': 'Xoá dòng danh sách cho phép',
  'agent.create': 'Tạo agent',
  'agent.update': 'Cập nhật agent',
  'agent.suspend': 'Tạm ngưng agent',
  'agent.reactivate': 'Kích hoạt lại agent',
  'token.issue': 'Cấp mã truy cập agent',
  'token.rotate': 'Xoay mã truy cập agent',
  'token.revoke': 'Thu hồi mã truy cập agent',
  'invite.create': 'Gửi lời mời thành viên',
  'invite.resend': 'Gửi lại lời mời',
  'invite.revoke': 'Thu hồi lời mời',
  'member.role.change': 'Đổi vai trò thành viên',
  'member.lock': 'Khóa tài khoản thành viên',
  'member.unlock': 'Mở khóa tài khoản thành viên',
  'member.grant.create': 'Cấp quyền xem hội thoại',
  'member.grant.revoke': 'Thu hồi quyền xem hội thoại',
  'member.sessions.revoke': 'Thu hồi phiên thành viên',
  'session.revoke': 'Thu hồi phiên đăng nhập',
  'auth.failed': 'Đăng nhập thất bại',
  'message.send': 'Gửi tin nhắn',
  'message.inspect': 'Kiểm tra tin nhắn (metadata)',
  'message.purge': 'Xoá tin nhắn theo hạn lưu',
  'retention.run': 'Chạy dọn dữ liệu hết hạn',
  'identity.invite_created': 'Tạo lời mời thành viên',
  'identity.invite_resent': 'Gửi lại lời mời',
  'identity.invite_revoked': 'Thu hồi lời mời',
  'identity.invite_accepted': 'Chấp nhận lời mời',
  'identity.invite_expired': 'Lời mời hết hạn',
  'identity.invite_mail_failed': 'Gửi thư mời thất bại',
  'identity.invite_google_start': 'Bắt đầu nhận lời mời bằng Google',
  'identity.member_role_changed': 'Đổi vai trò thành viên',
  'identity.member_locked': 'Khóa tài khoản thành viên',
  'identity.member_unlocked': 'Mở khóa tài khoản thành viên',
  'identity.member_sessions_revoke_requested':
    'Yêu cầu thu hồi phiên thành viên',
  'identity.member_sessions_revoked': 'Đã thu hồi phiên thành viên',
  'identity.member_sessions_revoke_failed':
    'Thu hồi phiên thành viên thất bại',
  'identity.member_sessions_revoke_resumed':
    'Tiếp tục thu hồi phiên thành viên',
  'identity.thread_grant_created': 'Cấp quyền xem hội thoại',
  'identity.thread_grant_revoked': 'Thu hồi quyền xem hội thoại',
  'identity.password_change': 'Đổi mật khẩu',
  'identity.profile_update': 'Cập nhật hồ sơ',
  'identity.totp_disable': 'Tắt xác thực hai lớp',
  'identity.backup_codes_regenerate': 'Tạo lại mã dự phòng',
  'identity.step_up': 'Xác nhận lại danh tính',
  'identity.sensitive_confirmation': 'Xác nhận thao tác nhạy cảm',
  'identity.session_revoke': 'Thu hồi phiên đăng nhập',
  'identity.session_unlocked': 'Mở khóa phiên',
  'identity.session_locked_inactivity': 'Khóa phiên do không hoạt động',
  'identity.active_organization_switch': 'Chuyển tổ chức đang dùng',
  'identity.owner_bootstrap': 'Khởi tạo Chủ sở hữu',
  'viewer.thread.read': 'Xem hội thoại (chỉ xem)',
  'viewer.thread.monitor_read': 'Xem hội thoại qua Monitor',
  'viewer.thread.grant': 'Cấp quyền xem hội thoại',
  'viewer.asset.download': 'Tải tệp đính kèm (chỉ xem)',
};

export function auditActionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

/** Options for the main "loại hành động" select (exact codes). */
export const AUDIT_ACTION_OPTIONS: Array<{ value: string; label: string }> =
  Object.entries(ACTION_LABELS)
    .map(([value, label]) => ({ value, label: `${label} (${value})` }))
    .sort((a, b) => a.label.localeCompare(b.label, 'vi'));

/**
 * Actor presentation: `human:<userId>` is a person, `system`
 * and `admin` are named, anything else is an agent handle.
 * The raw actor stays visible as the secondary line so an
 * exact-match filter value can still be copied from the row.
 */
/** Friendly actor name: no raw human UUID as the headline. */
export function auditActorLabel(actor: string): string {
  if (actor.startsWith('human:')) {
    const id = actor.slice('human:'.length);
    return id ? `Người dùng · ${id.slice(0, 8)}` : 'Người dùng';
  }
  if (actor === 'system') return 'Hệ thống';
  if (actor === 'admin') return 'Quản trị hệ thống';
  return actor;
}

export function auditActorKind(actor: string): 'Người' | 'Agent' | 'Hệ thống' {
  if (actor.startsWith('human:')) return 'Người';
  if (actor === 'system' || actor === 'admin') return 'Hệ thống';
  return 'Agent';
}

/** Compact tabular local time, export form `21/12 08:14:22`. */
export function formatAuditTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:` +
    `${pad(date.getSeconds())}`;
}

/**
 * Client search scope: only rows already loaded (plan mục 4).
 * Matches actor, action label + raw code and target, case- and
 * diacritic-insensitive. No API call, no extra page fetch.
 */
export function filterAuditRows(
  rows: SettingsAuditEntry[], query: string,
): SettingsAuditEntry[] {
  if (!query.trim()) return rows;
  return rows.filter((row) => matchesSearch(
    query, row.actor, row.action, auditActionLabel(row.action),
    row.targetType, row.targetId,
  ));
}
