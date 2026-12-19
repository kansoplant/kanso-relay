import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { ApiError, describeApiError } from '@/lib/api';
import {
  publicIdentityApi,
  type AcceptInviteResult, type IdentityApi, type InvitePreview,
} from '@/lib/identity-api';

export interface UseAcceptInviteOptions {
  token: string | null;
  api?: IdentityApi;
  navigate?: (url: string) => void;
}

/**
 * State + actions for the public accept-invite page (ES-22:
 * hook thinks, component displays). Preview load, password
 * accept and Google start live here; the page only renders.
 */
export function useAcceptInvite({ token, api: injected, navigate }: UseAcceptInviteOptions) {
  const api = useMemo(() => injected ?? publicIdentityApi(), [injected]);
  const go = navigate ?? ((url: string) => window.location.assign(url));
  const [preview, setPreview] = useState<InvitePreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(
    token ? null : 'Liên kết mời thiếu mã xác nhận — hãy mở lại liên kết trong email mời, hoặc xin lời mời mới.',
  );
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'password' | 'google' | null>(null);
  const [done, setDone] = useState<AcceptInviteResult | null>(null);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    api.previewInvite(token)
      .then((result) => { if (!cancelled) setPreview(result); })
      .catch((err: unknown) => {
        if (cancelled) return;
        setLoadError(
          err instanceof ApiError && [404, 409, 410].includes(err.status)
            ? 'Lời mời không còn hiệu lực — có thể đã hết hạn, đã được dùng hoặc đã bị thu hồi. Hãy xin lời mời mới.'
            : describeApiError(err),
        );
      });
    return () => { cancelled = true; };
  }, [api, token]);

  const submitPassword = async (event: FormEvent) => {
    event.preventDefault();
    if (!token) return;
    if (password.length < 8) { setError('Mật khẩu cần ít nhất 8 ký tự.'); return; }
    if (password !== confirm) { setError('Hai lần nhập mật khẩu chưa khớp.'); return; }
    setBusy('password');
    setError(null);
    try {
      const result = await api.acceptInvite(token, password, {
        displayName: displayName.trim() || undefined,
        email: preview?.email ?? undefined,
      });
      setDone(result);
    } catch (err) {
      setError(describeApiError(err));
    } finally {
      setBusy(null);
    }
  };

  const submitGoogle = async () => {
    if (!token) return;
    setBusy('google');
    setError(null);
    try {
      await api.startGoogleAccept(token, go);
    } catch (err) {
      setError(describeApiError(err));
      setBusy(null);
    }
  };

  return {
    preview, loadError, displayName, setDisplayName,
    password, setPassword, confirm, setConfirm,
    error, busy, done, go, submitPassword, submitGoogle,
  };
}
