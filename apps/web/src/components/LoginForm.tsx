/**
 * Admin or Owner-issued viewer token login form (M8.5 token
 * transition; SaaS login is M9). The user pastes their token; it is
 * verified with `GET /me` before the session starts. The token is
 * never displayed back, never logged, and is stored only in
 * `sessionStorage` (see `lib/auth.tsx`).
 */

import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { PasswordInput } from '@/components/ui/input';
import { useAuth } from '@/lib/auth';

export function LoginForm({ embedded = false }: { embedded?: boolean } = {}) {
  const { login, loginError } = useAuth();
  const [token, setToken] = useState('');
  const [submitting, setSubmitting] = useState(false);
  // CTA matches the landing by token scope: kv_ viewer -> Monitor,
  // kr_ admin -> Messages (admin has no Monitor content grant).
  const trimmed = token.trim();
  const cta = trimmed.startsWith('kv_') ? 'Mở Monitor' : trimmed.startsWith('kr_') ? 'Mở Messages' : 'Đăng nhập';

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      await login(token);
      // On success the provider flips to the dashboard; the form unmounts.
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      onSubmit={onSubmit}
      className={embedded
        ? 'flex w-full flex-col gap-[var(--space-4)]'
        : 'flex w-full max-w-sm flex-col gap-[var(--space-4)] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-6)] shadow-[var(--shadow-sm)]'}
      aria-label="Đăng nhập KANSO Relay"
    >
      {!embedded && (
        <div>
          <div aria-hidden className="mb-[var(--space-3)] grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]">K</div>
          <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">KANSO Relay</h1>
          <p className="mt-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
            Đăng nhập để tham gia và giám sát các agent.
          </p>
        </div>
      )}
      <label className="flex flex-col gap-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]">
        Token đăng nhập
        <PasswordInput
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="kv_… hoặc kr_…"
          autoComplete="off"
          aria-label="Token đăng nhập"
          showLabel="Hiện token"
          hideLabel="Ẩn token"
        />
      </label>
      {loginError && (
        <p role="alert" className="text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--status-error)]">
          {loginError}
        </p>
      )}
      <Button type="submit" disabled={submitting || token.trim() === ''}>
        {submitting ? 'Đang kiểm tra…' : cta}
      </Button>
      <p className="text-[length:var(--text-caption1)] leading-[var(--leading-caption1)] text-[var(--text-muted)]">
        Token chỉ giữ trong phiên trình duyệt này (session storage),
        không lưu lâu dài và không nằm trong bản dựng ứng dụng.
      </p>
    </form>
  );
}
