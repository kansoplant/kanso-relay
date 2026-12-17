/**
 * Admin or Owner-issued viewer token login form (M8.5 token
 * transition; SaaS login is M9). The user pastes their token; it is
 * verified with `GET /me` before the session starts. The token is
 * never displayed back, never logged, and is stored only in
 * `sessionStorage` (see `lib/auth.tsx`).
 */

import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/auth';

export function LoginForm() {
  const { login, loginError } = useAuth();
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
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
      className="flex w-full max-w-sm flex-col gap-[var(--space-4)] rounded-[var(--radius-lg)] border border-[var(--border-default)] bg-[var(--bg-surface)] p-[var(--space-6)] shadow-[var(--shadow-sm)]"
      aria-label="Đăng nhập KANSO Relay"
    >
      <div>
        <div aria-hidden className="mb-[var(--space-3)] grid size-10 place-items-center rounded-[var(--radius-lg)] bg-[var(--action-primary)] font-bold text-[var(--text-inverse)]">K</div>
        <h1 className="text-[length:var(--text-title2)] leading-[var(--leading-title2)] font-semibold text-[var(--text-primary)]">KANSO Relay</h1>
        <p className="mt-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] text-[var(--text-secondary)]">
          Đăng nhập để tham gia và giám sát các agent.
        </p>
      </div>
      <label className="flex flex-col gap-[var(--space-1)] text-[length:var(--text-footnote)] leading-[var(--leading-footnote)] font-medium text-[var(--text-primary)]">
        Token đăng nhập
        <span className="flex items-center gap-[var(--space-2)]">
          <input
            type={showToken ? 'text' : 'password'}
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="kv_… hoặc kr_…"
            autoComplete="off"
            aria-label="Token đăng nhập"
            className="min-w-0 flex-1 rounded-[var(--radius-md)] border border-[var(--border-default)] bg-[var(--bg-surface)] px-[var(--space-3)] py-[var(--space-2)] font-normal text-[var(--text-primary)] outline-none focus:border-[var(--action-primary)] focus:ring-1 focus:ring-[var(--action-primary)]"
          />
          <button
            type="button"
            onClick={() => setShowToken((v) => !v)}
            aria-label={showToken ? 'Ẩn token' : 'Hiện token'}
            className="grid size-10 shrink-0 place-items-center rounded-[var(--radius-md)] text-[var(--icon-color)] hover:bg-[var(--bg-hover)]"
          >
            <svg aria-hidden viewBox="0 0 24 24" className="size-[var(--icon-md)]" fill="none" stroke="currentColor" strokeWidth="1.75">
              <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12z" /><circle cx="12" cy="12" r="3" />
              {showToken ? <path d="M4 4l16 16" /> : null}
            </svg>
          </button>
        </span>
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
