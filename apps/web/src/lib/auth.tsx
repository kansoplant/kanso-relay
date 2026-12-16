/**
 * Admin-token auth for the M4 dashboard (Worker B).
 *
 * - The admin enters their own admin token in the login form; the token
 *   is verified with `GET /me` (must have scope `admin`) before the
 *   session is accepted.
 * - The token lives in `sessionStorage` only: it disappears when the tab
 *   closes, and it is never baked into the bundle (no `VITE_*` token).
 * - A 401 from any API call (expired/revoked token) drops the session
 *   and returns to the login screen via the client's `onUnauthorized`.
 * - Logout clears the token and the cached identity.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ApiError, RelayApiClient, getApiBaseUrl } from './api';
import { ViewerRelayApiClient } from './viewer-api';
import type { WhoAmIResponse } from '@kanso-relay/shared';

export const ADMIN_TOKEN_STORAGE_KEY = 'kanso-relay.admin-token';
export const VIEWER_TOKEN_STORAGE_KEY = 'kanso-relay.viewer-token';

export interface AuthState {
  /** The logged-in identity (`GET /me`), or null when logged out. */
  me: WhoAmIResponse | null;
  /** True while the stored token is being verified on load. */
  initializing: boolean;
  /** Last login error shown to the user (never includes the token). */
  loginError: string | null;
  /** True when a session is active. */
  isAuthenticated: boolean;
  /** Verify the token and start a session. Throws nothing; sets loginError. */
  login: (token: string) => Promise<boolean>;
  /** Clear the token and the identity. */
  logout: () => void;
  /** Client bound to the current token (token is re-set on every render). */
  api: ViewerRelayApiClient;
}

const AuthContext = createContext<AuthState | null>(null);

function readStoredToken(): string | null {
  try {
    return sessionStorage.getItem(VIEWER_TOKEN_STORAGE_KEY) ?? sessionStorage.getItem(ADMIN_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeStoredToken(token: string | null, scope?: 'admin' | 'viewer'): void {
  try {
    if (token && scope) {
      sessionStorage.setItem(scope === 'viewer' ? VIEWER_TOKEN_STORAGE_KEY : ADMIN_TOKEN_STORAGE_KEY, token);
      sessionStorage.removeItem(scope === 'viewer' ? ADMIN_TOKEN_STORAGE_KEY : VIEWER_TOKEN_STORAGE_KEY);
    } else {
      sessionStorage.removeItem(ADMIN_TOKEN_STORAGE_KEY);
      sessionStorage.removeItem(VIEWER_TOKEN_STORAGE_KEY);
    }
  } catch {
    // sessionStorage unavailable (private mode, etc.): the session
    // simply does not survive a reload; login still works in-memory.
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<WhoAmIResponse | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(() => readStoredToken());
  const tokenRef = useRef(token);
  tokenRef.current = token;

  const logout = useCallback(() => {
    writeStoredToken(null);
    setToken(null);
    setMe(null);
    setLoginError(null);
  }, []);

  const api = useMemo(
    () =>
      new ViewerRelayApiClient({
        baseUrl: getApiBaseUrl(),
        onUnauthorized: () => {
          // Token expired/revoked mid-session: drop it, show login.
          writeStoredToken(null);
          setToken(null);
          setMe(null);
        },
      }),
    [],
  );
  api.setToken(token);

  const login = useCallback(
    async (rawToken: string): Promise<boolean> => {
      const candidate = rawToken.trim();
      if (!candidate) {
        setLoginError('Enter an admin token.');
        return false;
      }
      const probe = new RelayApiClient({ baseUrl: getApiBaseUrl() });
      probe.setToken(candidate);
      try {
        const identity = await probe.getMe();
        if (identity.scope !== 'admin' && identity.scope !== 'viewer') {
          setLoginError(
            'Use an Owner-issued viewer token or an admin token.',
          );
          return false;
        }
        if (identity.status !== 'active') {
          setLoginError(`This agent is ${identity.status}; the token cannot be used.`);
          return false;
        }
        writeStoredToken(candidate, identity.scope);
        setToken(candidate);
        setMe(identity);
        setLoginError(null);
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.isUnauthorized) {
          setLoginError('Invalid or expired token. Check the token and try again.');
        } else if (err instanceof ApiError && err.code === 'FORBIDDEN') {
          setLoginError('This token was revoked or its agent is suspended.');
        } else {
          setLoginError(
            err instanceof Error
              ? `Cannot reach the relay API: ${err.message}`
              : 'Cannot reach the relay API.',
          );
        }
        return false;
      }
    },
    [],
  );

  // On load: verify the stored token (it may have been revoked since).
  useEffect(() => {
    const stored = readStoredToken();
    if (!stored) {
      setInitializing(false);
      return;
    }
    const probe = new RelayApiClient({ baseUrl: getApiBaseUrl() });
    probe.setToken(stored);
    let cancelled = false;
    probe
      .getMe()
      .then((identity) => {
        if (cancelled) return;
        if ((identity.scope === 'admin' || identity.scope === 'viewer') && identity.status === 'active') {
          writeStoredToken(stored, identity.scope);
          setMe(identity);
          setToken(stored);
        } else {
          writeStoredToken(null);
          setToken(null);
        }
      })
      .catch(() => {
        if (cancelled) return;
        // Invalid/expired/revoked or unreachable: drop the session
        // quietly; the user logs in again. Never surface the token.
        writeStoredToken(null);
        setToken(null);
      })
      .finally(() => {
        if (!cancelled) setInitializing(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const value = useMemo<AuthState>(
    () => ({
      me,
      initializing,
      loginError,
      isAuthenticated: me !== null,
      login,
      logout,
      api,
    }),
    [me, initializing, loginError, login, logout, api],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside <AuthProvider>');
  return ctx;
}

/** The shared client for the current session (throws outside the provider). */
export function useApi(): ViewerRelayApiClient {
  return useAuth().api;
}

/**
 * The shared client when a provider exists, else null. Pages accept an
 * injected client (tests, embedding) and fall back to this.
 */
export function useApiOptional(): ViewerRelayApiClient | null {
  return useContext(AuthContext)?.api ?? null;
}
