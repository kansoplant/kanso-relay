import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, describeApiError } from '@/lib/api';
import {
  publicIdentityApi,
  type AcceptInviteResult, type IdentityApi,
} from '@/lib/identity-api';

export interface UseGoogleCompleteOptions {
  api?: IdentityApi;
  navigate?: (url: string) => void;
}

function completeError(err: unknown): string {
  if (err instanceof ApiError) {
    const code = err.details?.identityCode;
    if (code === 'invite_email_mismatch' || err.status === 403) {
      return 'Email Google vừa đăng nhập không khớp email được mời. Hãy mở lại liên kết mời và chọn đúng tài khoản Google.';
    }
    if (code === 'invite_binding_expired' || err.status === 410) {
      return 'Phiên chấp nhận lời mời đã hết hạn. Hãy mở lại liên kết trong email mời để bắt đầu lại.';
    }
    if (err.status === 401) {
      return 'Chưa có phiên đăng nhập Google. Hãy mở lại liên kết trong email mời để bắt đầu lại.';
    }
    if ([404, 409].includes(err.status)) {
      return 'Lời mời không còn hiệu lực — có thể đã được dùng hoặc đã bị thu hồi. Hãy xin lời mời mới.';
    }
  }
  return describeApiError(err);
}

/**
 * State + one-time completion for the Google invite return
 * page (ES-22: hook thinks, component displays). The binding
 * cookie + Google session are consumed exactly once, so the
 * effect is ref-guarded against StrictMode double-invocation.
 */
export function useGoogleComplete({ api: injected, navigate }: UseGoogleCompleteOptions) {
  const api = useMemo(() => injected ?? publicIdentityApi(), [injected]);
  const go = navigate ?? ((url: string) => window.location.assign(url));
  const started = useRef(false);
  const [done, setDone] = useState<AcceptInviteResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    api.completeGoogleAccept()
      .then((result) => setDone(result))
      .catch((err: unknown) => setError(completeError(err)));
  }, [api]);

  return { done, error, go };
}
