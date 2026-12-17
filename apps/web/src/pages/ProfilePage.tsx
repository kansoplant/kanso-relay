import { useEffect, useState } from 'react';
import type { ProfilePreferences } from '@kanso-relay/shared';
import { Avatar } from '@/components/shared';
import { useApi } from '@/lib/auth';
import { getProfilePreferences, updateProfilePreferences } from '@/lib/viewer-api';
const label = 'block text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]';
const input = 'mt-[var(--space-1)] w-full rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-3)] py-[var(--space-2)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-primary)]';
/** M8.5 Profile: frame + real preferences. Password/2FA/sessions are M9. */
export function ProfilePage({ displayName, handle, role }: { displayName?: string; handle?: string; role: string }) {
  const api = useApi();
  const [prefs, setPrefs] = useState<ProfilePreferences | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => { let live = true;
    getProfilePreferences(api).then((p) => { if (live) setPrefs(p); })
      .catch((e: unknown) => { if (live) setError(e instanceof Error ? e.message : 'Không tải được tùy chọn'); });
    return () => { live = false; }; }, [api]);
  const save = async () => { if (!prefs) return; setSaved(false);
    try { setPrefs(await updateProfilePreferences(api, prefs)); setSaved(true); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : 'Không lưu được tùy chọn'); } };
  const name = displayName ?? handle ?? 'Profile';
  return <section className="mx-auto max-w-xl p-[var(--space-6)]">
    <div className="rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-6)]">
      <Avatar name={name} size="lg" />
      <h1 className="mt-[var(--space-4)] text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">{name}</h1>
      <p className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">{handle} · {role}</p>
      <h2 className="mt-[var(--space-6)] font-semibold text-[var(--text-primary)]">Tùy chọn</h2>
      {error ? <p role="alert" className="mt-[var(--space-2)] text-[var(--status-error)]">{error}</p> : null}
      {!prefs && !error ? <p role="status" className="mt-[var(--space-2)] text-[var(--text-secondary)]">Đang tải tùy chọn…</p> : null}
      {prefs ? <div className="mt-[var(--space-3)] space-y-[var(--space-3)]">
        <label className={label}>Giao diện
          <select aria-label="Giao diện" className={input} value={prefs.theme}
            onChange={(e) => setPrefs({ ...prefs, theme: e.target.value as ProfilePreferences['theme'] })}>
            <option value="system">Theo hệ thống</option><option value="light">Sáng</option><option value="dark">Tối</option>
          </select></label>
        <label className={label}>Mật độ
          <select aria-label="Mật độ" className={input} value={prefs.density}
            onChange={(e) => setPrefs({ ...prefs, density: e.target.value as ProfilePreferences['density'] })}>
            <option value="comfortable">Thoải mái</option><option value="compact">Gọn</option>
          </select></label>
        <label className={label}>Ngôn ngữ
          <select aria-label="Ngôn ngữ" className={input} value={prefs.language}
            onChange={(e) => setPrefs({ ...prefs, language: e.target.value as ProfilePreferences['language'] })}>
            <option value="vi">Tiếng Việt</option><option value="en">English</option>
          </select></label>
        <label className="flex min-h-11 items-center gap-[var(--space-2)] text-[var(--text-primary)]">
          <input type="checkbox" checked={prefs.notificationsEnabled}
            onChange={(e) => setPrefs({ ...prefs, notificationsEnabled: e.target.checked })} />
          Thông báo trong ứng dụng</label>
        <button type="button" onClick={save}
          className="min-h-11 rounded-[var(--radius-md)] bg-[var(--action-primary)] px-[var(--space-4)] font-semibold text-[var(--text-inverse)]">Lưu tùy chọn</button>
        {saved ? <p role="status" className="text-[var(--text-secondary)]">Đã lưu.</p> : null}
      </div> : null}
      <p className="mt-[var(--space-6)] border-t border-[var(--border-default)] pt-[var(--space-4)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
        Bảo mật đăng nhập, mật khẩu, 2FA và phiên thuộc M9; M8.5 không hiện điều khiển giả.</p>
    </div></section>;
}
