/**
 * Route allowlist for the embedded auth library (spec §6, Slice 0
 * criterion 7). The library exposes ~40 endpoints; only the routes
 * below may reach it. Everything else under /api/auth/ is an exact
 * 404 at the Relay layer, before the library sees it — including
 * sign-up, account linking/unlinking, email change, user deletion,
 * access-token and admin/organization plugin routes.
 *
 * Password-reset routes are allowlisted only when mail is enabled
 * (spec §8). Session list/revoke for devices is served by Relay
 * (/identity/sessions, token-redacted); the library revoke routes
 * stay allowlisted for the sign-out-everywhere flows.
 *
 * Settings S4 account actions (change-password, update-user,
 * two-factor/disable, two-factor/generate-backup-codes) are
 * deliberately NOT allowlisted: they run server-side through
 * Relay wrappers (/identity/settings/profile/*) so step-up, rate
 * limit, audit and session revocation cannot be bypassed by
 * calling the library route directly. Each such route stays an
 * exact 404 here.
 */

export interface AllowlistedRoute {
  method: string;
  /** Exact path, or prefix when it ends with `/*`. */
  path: string;
}

const BASE_ROUTES: readonly AllowlistedRoute[] = [
  { method: 'POST', path: '/api/auth/sign-in/email' },
  { method: 'POST', path: '/api/auth/sign-in/social' },
  { method: 'GET', path: '/api/auth/get-session' },
  { method: 'POST', path: '/api/auth/sign-out' },
  { method: 'POST', path: '/api/auth/revoke-session' },
  { method: 'POST', path: '/api/auth/revoke-other-sessions' },
  { method: 'POST', path: '/api/auth/two-factor/enable' },
  { method: 'POST', path: '/api/auth/two-factor/verify-totp' },
  { method: 'POST', path: '/api/auth/two-factor/verify-backup-code' },
  { method: 'POST', path: '/api/auth/two-factor/get-totp-uri' },
];

const MAIL_ROUTES: readonly AllowlistedRoute[] = [
  { method: 'POST', path: '/api/auth/request-password-reset' },
  { method: 'POST', path: '/api/auth/reset-password' },
];

export function allowlistedAuthRoutes(mailEnabled: boolean, oauthProviderId: string | null = null): AllowlistedRoute[] {
  return [...BASE_ROUTES, ...(oauthProviderId ? [{ method: 'GET', path: `/api/auth/callback/${oauthProviderId}` }] : []), ...(mailEnabled ? MAIL_ROUTES : [])];
}

export function isAllowlistedAuthRoute(
  method: string,
  path: string,
  mailEnabled: boolean,
  oauthProviderId: string | null = null,
): boolean {
  return allowlistedAuthRoutes(mailEnabled, oauthProviderId).some((route) => {
    if (route.method !== method.toUpperCase()) return false;
    if (route.path.endsWith('/*')) {
      const prefix = route.path.slice(0, -1); // keeps trailing slash
      const rest = path.slice(prefix.length);
      // One provider segment only: /callback/google, not /callback/a/b.
      return path.startsWith(prefix) && rest.length > 0 && !rest.includes('/');
    }
    return path === route.path;
  });
}

/**
 * Entry routes where an over-cap session is revoked silently and the
 * request continues, so nobody is locked out of signing in fresh
 * (Slice 0 wrapper 1).
 */
const ENTRY_PREFIXES = [
  '/api/auth/sign-in/',
  '/api/auth/callback/',
  '/api/auth/request-password-reset',
  '/api/auth/reset-password',
];

export function isEntryAuthRoute(path: string): boolean {
  return ENTRY_PREFIXES.some((prefix) => path.startsWith(prefix));
}

/**
 * Routes an enroll-only session may reach: privileged user without
 * verified TOTP has zero authority until enrollment verify succeeds
 * (Slice 0 wrapper 3). /identity/me is included so the UI can route
 * to enrollment; it returns gate status only, no authority.
 */
const ENROLL_ONLY_PATHS = new Set([
  '/api/auth/two-factor/enable',
  '/api/auth/two-factor/verify-totp',
  '/api/auth/get-session',
  '/api/auth/sign-out',
  '/identity/me',
  '/identity/routing',
  '/identity/sign-in-capabilities',
  '/identity/step-up',
]);

export function isEnrollOnlyRoute(path: string): boolean {
  return ENROLL_ONLY_PATHS.has(path);
}

export function isAuthPath(path: string): boolean {
  return path === '/api/auth' || path.startsWith('/api/auth/');
}

export function isIdentityPath(path: string): boolean {
  return path === '/identity' || path.startsWith('/identity/');
}
