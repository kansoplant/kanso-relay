/**
 * Profile > Phiên đăng nhập (visual S4): divider box of device
 * sessions (rows px16 py12, current row selected with a
 * "Hiện tại" badge, real active count) with per-device revoke
 * + revoke-others, backed by /identity/sessions. No session
 * location or full IP is shown. Revoke is Gate B sensitive
 * (ADR-0028): the code box opens in place via the shared
 * coordinator. Revoking the current device signs out.
 */
import { useCallback, useEffect, useState } from 'react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  profileBodyTextCls, profileRowTitleCls,
} from './profile-classes';
import { useHumanAuth } from '@/lib/human-auth';
import type { DeviceSession } from '@/lib/human-session-api';

function deviceLabel(session: DeviceSession): string {
  const ua = session.userAgent ?? '';
  if (/iPhone|iPad/.test(ua)) return 'iPhone / iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Thiết bị';
}

export function ProfileSecurity({ runWithStepUp }: {
  runWithStepUp: <T>(fn: () => Promise<T>) => Promise<T>;
}) {
  const { api, refresh, signOut } = useHumanAuth();
  const [sessions, setSessions] = useState<DeviceSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setSessions(await api.listSessions());
      setError(null);
    } catch {
      setError('Không tải được danh sách thiết bị. Thử lại sau.');
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  async function revoke(session: DeviceSession) {
    setBusy(session.sessionId);
    setNotice(null);
    try {
      await runWithStepUp(() => api.revokeSession(session.sessionId));
      if (session.current) {
        await signOut();
        return;
      }
      setNotice('Đã thu hồi phiên của thiết bị đó.');
      await load();
    } catch {
      setError('Không thu hồi được phiên. Thử lại sau.');
    } finally {
      setBusy(null);
    }
  }

  async function revokeOthers() {
    setBusy('others');
    setNotice(null);
    try {
      const revoked = await runWithStepUp(
        () => api.revokeOtherSessions());
      setNotice(revoked > 0
        ? `Đã thu hồi ${revoked} phiên khác.`
        : 'Không có phiên nào khác.');
      await load();
      await refresh();
    } catch {
      setError('Không thu hồi được các phiên khác. Thử lại sau.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="flex flex-col gap-3 p-4 md:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className={profileRowTitleCls}>Thiết bị và phiên đăng nhập</p>
          <p className={`mt-0.5 ${profileBodyTextCls}`}>
            {sessions
              ? `${sessions.length} phiên đang hoạt động trên tài khoản của bạn. Thu hồi một thiết bị sẽ đăng xuất thiết bị đó ngay ở yêu cầu kế tiếp.`
              : 'Thiết bị đang đăng nhập bằng tài khoản của bạn.'}
          </p>
        </div>
        {sessions && sessions.length > 1 && (
          <Button
            type="button"
            variant="destructive-outline"
            className="shrink-0"
            disabled={busy !== null}
            onClick={() => void revokeOthers()}
          >
            {busy === 'others'
              ? 'Đang thu hồi…'
              : 'Đăng xuất phiên khác'}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-[var(--status-error)]">{error}</p>
      )}
      {notice && (
        <p role="status" className={profileBodyTextCls}>{notice}</p>
      )}
      {!sessions && !error && (
        <p role="status" className={profileBodyTextCls}>
          Đang tải thiết bị…
        </p>
      )}
      {sessions && (
        <ul className="divide-y divide-[var(--border-default)] overflow-hidden rounded-[var(--radius-sm)] border border-[var(--border-default)]">
          {sessions.map((session) => (
            <li
              key={session.sessionId}
              className={cn(
                'flex flex-wrap items-center justify-between gap-3 px-4 py-3',
                session.current && 'bg-[var(--bg-selected)]',
              )}
            >
              <span className="min-w-0">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="text-[length:var(--text-label-md)] leading-[var(--leading-label-md)] font-medium text-[var(--text-primary)]">
                    {deviceLabel(session)}
                  </span>
                  {session.current && (
                    <Badge variant="primary">Hiện tại</Badge>
                  )}
                </span>
                <span className={`mt-0.5 block ${profileBodyTextCls}`}>
                  Dùng gần nhất{' '}
                  {new Date(
                    session.lastActivityAt ?? session.updatedAt,
                  ).toLocaleString('vi-VN')}
                  {session.locked ? ' · Đang khóa mềm' : ''}
                  {session.mfaVerifiedAt
                    ? ' · Đã xác thực hai lớp trong phiên'
                    : ''}
                </span>
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0"
                disabled={busy !== null}
                onClick={() => void revoke(session)}
              >
                {busy === session.sessionId
                  ? 'Đang thu hồi…'
                  : session.current
                    ? 'Đăng xuất thiết bị này'
                    : 'Đăng xuất'}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
