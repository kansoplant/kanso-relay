/**
 * Admin or Owner-issued viewer token login form.
 *
 * The user pastes their token; it is verified with `GET /me`
 * before the session starts. The token is never displayed back, never
 * logged, and is stored only in `sessionStorage` (see `lib/auth.tsx`).
 */

import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/auth';

export function LoginForm() {
  const { login, loginError } = useAuth();
  const [token, setToken] = useState('');
  const [submitting, setSubmitting] = useState(false);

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
      className="flex w-full max-w-sm flex-col gap-4 rounded-lg border border-neutral-200 bg-white p-6 shadow-sm"
      aria-label="KANSO Relay sign in"
    >
      <div>
        <h1 className="text-xl font-semibold tracking-tight">KANSO Relay</h1>
        <p className="mt-1 text-sm text-neutral-500">
          Sign in with your Relay token to open your conversations.
        </p>
      </div>
      <label className="flex flex-col gap-1 text-sm font-medium">
        Relay token
        <input
          type="password"
          value={token}
          onChange={(e) => setToken(e.target.value)}
          placeholder="kv_…"
          autoComplete="off"
          aria-label="Relay token"
          className="rounded-md border border-neutral-300 px-3 py-2 text-sm font-normal outline-none focus:border-neutral-900 focus:ring-1 focus:ring-neutral-900"
        />
      </label>
      {loginError && (
        <p role="alert" className="text-sm text-red-600">
          {loginError}
        </p>
      )}
      <Button type="submit" disabled={submitting || token.trim() === ''}>
        {submitting ? 'Verifying…' : 'Sign in'}
      </Button>
      <p className="text-xs text-neutral-400">
        The token is kept in this tab only (session storage) and is never
        saved in the app bundle.
      </p>
    </form>
  );
}
