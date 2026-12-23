/**
 * Profile > Bảo mật (M9 Slice 4): device sessions with per-device
 * revoke + revoke-others, backed by /identity/sessions (token
 * redacted server-side). Revoke is Gate B sensitive (ADR-0028):
 * the code box opens in place via the shared coordinator.
 * Revoking the current device signs out.
 */
import { useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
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
    <section aria-label="Bảo mật đăng nhập" className="mt-[var(--space-6)] border-t border-[var(--border-default)] pt-[var(--space-4)]">
      <h2 className="font-semibold text-[var(--text-primary)]">
        Bảo mật đăng nhập
      </h2>
      <p className="mt-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
        Thiết bị đang đăng nhập bằng tài khoản của bạn. Thu hồi một
        thiết bị sẽ đăng xuất thiết bị đó ngay ở yêu cầu kế tiếp.
      </p>
      {error && (
        <p role="alert" className="mt-[var(--space-2)] text-[var(--status-error)]">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-[var(--space-2)] text-[var(--text-secondary)]">
          {notice}
        </p>
      )}
      {!sessions && !error && (
        <p role="status" className="mt-[var(--space-2)] text-[var(--text-secondary)]">
          Đang tải thiết bị…
        </p>
      )}
      {sessions && (
        <ul className="mt-[var(--space-3)] flex flex-col gap-[var(--space-2)]">
          {sessions.map((session) => (
            <li
              key={session.sessionId}
              className="flex flex-wrap items-center justify-between gap-[var(--space-2)] rounded-[var(--radius-md)] border border-[var(--border-default)] p-[var(--space-3)]"
            >
              <span className="min-w-0">
                <strong className="block text-[var(--text-primary)]">
                  {deviceLabel(session)}
                  {session.current ? ' · Thiết bị này' : ''}
                </strong>
                <small className="text-[var(--text-muted)]">
                  Dùng gần nhất{' '}
                  {new Date(
                    session.lastActivityAt ?? session.updatedAt,
                  ).toLocaleString()}
                  {session.ipAddress ? ` · ${session.ipAddress}` : ''}
                  {session.locked ? ' · Đang khóa mềm' : ''}
                  {session.mfaVerifiedAt
                    ? ' · Đã xác thực hai lớp trong phiên'
                    : ''}
                </small>
              </span>
              <Button
                type="button"
                variant="outline"
                disabled={busy !== null}
                onClick={() => void revoke(session)}
              >
                {busy === session.sessionId
                  ? 'Đang thu hồi…'
                  : session.current
                    ? 'Đăng xuất thiết bị này'
                    : 'Thu hồi'}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {sessions && sessions.length > 1 && (
        <Button
          type="button"
          variant="outline"
          className="mt-[var(--space-3)]"
          disabled={busy !== null}
          onClick={() => void revokeOthers()}
        >
          {busy === 'others'
            ? 'Đang thu hồi…'
            : 'Thu hồi tất cả thiết bị khác'}
        </Button>
      )}
    </section>
  );
}
