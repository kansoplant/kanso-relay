/**
 * M9 Slice 2 identity client: Settings > Members + invite acceptance.
 *
 * Backend contract (apps/api/src/identity, docs/api/rest.md §5.12):
 * - GET    /identity/members -> { members: [{ userId, email,
 *   displayName, role, status, providers, totpVerified, memberSince,
 *   isSelf }], currentRole }
 * - GET    /identity/invites
 * - POST   /identity/invites { email, role, threadIds? }
 * - POST   /identity/invites/:id/resend
 * - DELETE /identity/invites/:id                    (revoke)
 * - POST   /identity/invites/accept/preview { token }
 *     -> { email, role, organizationId, status, expiresAt, googleAvailable }
 * - POST   /identity/invites/accept/password
 *     { token, password, displayName?, email? }
 *     -> { accepted, organizationId, role, grantCount, signedIn }
 * - POST   /identity/invites/accept/google/start { token }
 *     Sets the one-time binding cookie; returns
 *     { providerId, email, role, bindingExpiresInSeconds } — no
 *     signInUrl, so the client then starts social sign-in itself:
 *     POST /api/auth/sign-in/social { provider: providerId,
 *     callbackURL: <origin>/accept-invite/google-complete }
 * - POST   /identity/invites/accept/google/complete (session +
 *   binding cookie, no body) -> { accepted, organizationId, role,
 *   grantCount }
 *
 * The mail action URL carries the token in the fragment
 * (`/invite#token=...`, never sent to a server). The token is read
 * once, stripped from history, and only ever sent in request bodies
 * to these endpoints — never logged, never stored.
 */
import { getApiBaseUrl, RelayApiClient } from './api';
import { createMemberAdminApi, type MemberAdminApi } from './member-admin-api';
import { createSettingsAgentsApi, type SettingsAgentsApi } from './settings-agents-api';
export type { SettingsAgent, SettingsAgentToken, SettingsIssuedToken } from './settings-agents-api';
export type { HumanGrant, MemberCapabilities, ThreadOption, ThreadViewer } from './member-admin-api';

export type MemberRole = 'owner' | 'admin' | 'participant' | 'monitor';
export type InviteRole = Exclude<MemberRole, 'owner'>;
export type InviteStatus = 'pending' | 'accepted' | 'revoked' | 'expired';

/** Web route Better Auth returns to after Google sign-in. */
export const GOOGLE_COMPLETE_PATH = '/accept-invite/google-complete';

export interface Member {
  id: string;
  name: string;
  email: string;
  role: MemberRole;
  status?: string;
  joinedAt?: string | null;
  isSelf: boolean;
  providers?: string[];
  totpVerified?: boolean;
}

export interface Invite {
  id: string;
  email: string;
  role: InviteRole;
  status: InviteStatus;
  expiresAt: string | null;
  createdAt: string | null;
  invitedByName?: string | null;
  grantThreadIds?: string[];
  grantExpiresAt?: string | null;
  mailStatus?: string | null;
}

export interface MembersResult {
  members: Member[];
  /** Role of the signed-in caller (`currentRole` in the envelope). */
  currentRole: MemberRole | null;
  organizationName: string | null;
}

export interface InvitePreview {
  organizationName: string | null;
  organizationId: string | null;
  role: InviteRole;
  /** Invited email as returned by preview (token holder only). */
  email: string | null;
  /** Masked form for display, derived from `email` when needed. */
  emailMasked: string | null;
  expiresAt: string | null;
  /** False when Google sign-in is not configured on the server. */
  googleAvailable: boolean;
}

export interface AcceptInviteResult {
  accepted: boolean;
  organizationId: string | null;
  role: MemberRole | null;
  grantCount: number | null;
  /** Password accept only: a session cookie was issued. */
  signedIn: boolean | null;
  redirectTo: string | null;
}

export interface IdentityApi extends Partial<MemberAdminApi>, Partial<SettingsAgentsApi> {
  listMembers(): Promise<MembersResult>;
  listInvites(): Promise<Invite[]>;
  createInvite(body: { email: string; role: InviteRole; threadIds?: string[]; grantExpiresAt?: string }): Promise<Invite>;
  resendInvite(id: string): Promise<void>;
  revokeInvite(id: string): Promise<void>;
  previewInvite(token: string): Promise<InvitePreview>;
  acceptInvite(
    token: string,
    password: string,
    options?: { displayName?: string; email?: string },
  ): Promise<AcceptInviteResult>;
  /** Sets the binding cookie, then starts Google sign-in. */
  startGoogleAccept(token: string, navigate?: (url: string) => void): Promise<void>;
  /** Consumes the binding cookie with the Google session. */
  completeGoogleAccept(): Promise<AcceptInviteResult>;
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (typeof v === 'object' && v !== null ? (v as Rec) : {});
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

function rows(payload: unknown, key: string): Rec[] {
  if (Array.isArray(payload)) return payload.map(rec);
  const body = rec(payload);
  for (const candidate of [body[key], body.data, body.items]) {
    if (Array.isArray(candidate)) return candidate.map(rec);
  }
  return [];
}

export function normalizeRole(value: unknown): MemberRole {
  const role = typeof value === 'string' ? value.toLowerCase() : '';
  if (role === 'owner' || role === 'admin' || role === 'monitor') return role;
  if (role === 'monitor-only' || role === 'viewer') return 'monitor';
  return 'participant';
}

function inviteRole(value: unknown): InviteRole {
  const role = normalizeRole(value);
  return role === 'owner' ? 'participant' : role;
}

function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const [local, domain] = email.split('@');
  if (!domain) return email;
  return `${local.slice(0, 1)}***@${domain}`;
}

function normalizeMember(row: Rec): Member {
  const user = rec(row.user);
  const email = str(row.email) ?? str(user.email) ?? '';
  return {
    id: str(row.id) ?? str(row.userId) ?? str(user.id) ?? email,
    name: str(row.name) ?? str(row.displayName) ?? str(user.name) ?? email,
    email,
    role: normalizeRole(row.role),
    status: str(row.status) ?? undefined,
    joinedAt: str(row.joinedAt) ?? str(row.memberSince) ?? str(row.createdAt),
    isSelf: row.isSelf === true || row.current === true || row.isCurrentUser === true,
    providers: Array.isArray(row.providers) ? row.providers.filter((v): v is string => typeof v === 'string') : [],
    totpVerified: row.totpVerified === true,
  };
}

function normalizeInvite(row: Rec): Invite {
  const expiresAt = str(row.expiresAt);
  const raw = typeof row.status === 'string' ? row.status.toLowerCase() : '';
  let status: InviteStatus = 'pending';
  if (raw === 'accepted' || row.acceptedAt) status = 'accepted';
  else if (raw === 'revoked' || row.revokedAt) status = 'revoked';
  else if (raw === 'expired' || (expiresAt && new Date(expiresAt).getTime() <= Date.now())) status = 'expired';
  const invitedBy = rec(row.invitedBy);
  return {
    id: str(row.id) ?? '',
    email: str(row.email) ?? '',
    role: inviteRole(row.role),
    status,
    expiresAt,
    createdAt: str(row.createdAt),
    invitedByName: str(row.invitedByName) ?? str(invitedBy.name) ?? str(invitedBy.email),
    grantThreadIds: Array.isArray(row.grantThreadIds)
      ? row.grantThreadIds.filter((v): v is string => typeof v === 'string') : [],
    grantExpiresAt: str(row.grantExpiresAt),
    mailStatus: str(row.mailStatus),
  };
}

function normalizeAccept(payload: unknown): AcceptInviteResult {
  const body = rec(rec(payload).data ?? payload);
  return {
    accepted: body.accepted === true,
    organizationId: str(body.organizationId),
    role: body.role ? normalizeRole(body.role) : null,
    grantCount: typeof body.grantCount === 'number' ? body.grantCount : null,
    signedIn: typeof body.signedIn === 'boolean' ? body.signedIn : null,
    redirectTo: str(body.redirectTo) ?? str(body.url),
  };
}

export function createIdentityApi(source: RelayApiClient): IdentityApi {
  // Identity endpoints are cookie-session only, so never ride the
  // caller's token client: a kv_/kr_ session has no identity cookie
  // and its 401 (or a capability 403) must not fire the token
  // client's onUnauthorized logout. Derive a cookie-only client
  // (same base URL/fetch, no Bearer, no hook) — lazily, so merely
  // constructing this api never touches the source client.
  let cookie: RelayApiClient | null = null;
  const client = {
    request: <T>(path: string, init?: RequestInit): Promise<T> =>
      (cookie ??= source.withoutBearerAuth()).request<T>(path, init),
  } as RelayApiClient;
  return {
    ...createMemberAdminApi(client),
    ...createSettingsAgentsApi(client),
    async listMembers() {
      const payload: unknown = await client.request('/identity/members', { credentials: 'include' });
      const body = rec(payload);
      const org = rec(body.organization);
      const members = rows(payload, 'members').map(normalizeMember);
      const reported = body.currentRole ?? body.viewerRole ?? rec(body.currentUser).role;
      return {
        members,
        currentRole: reported ? normalizeRole(reported) : (members.find((m) => m.isSelf)?.role ?? null),
        organizationName: str(body.organizationName) ?? str(org.name),
      };
    },
    async listInvites() {
      // status=all: expired invites stay visible so they can be
      // re-issued; the hook filters to pending + expired.
      const payload: unknown = await client.request('/identity/invites?status=all', { credentials: 'include' });
      return rows(payload, 'invites').map(normalizeInvite);
    },
    async createInvite(body) {
      const payload: unknown = await client.request('/identity/invites', {
        method: 'POST', credentials: 'include',
        body: JSON.stringify(body),
      });
      const row = rec(rec(payload).invite ?? rec(payload).data ?? payload);
      // A create response may be a bare acknowledgement; fall back to input.
      return normalizeInvite({ email: body.email, role: body.role, status: 'pending', ...row });
    },
    async resendInvite(id) {
      await client.request(`/identity/invites/${encodeURIComponent(id)}/resend`, { method: 'POST', credentials: 'include' });
    },
    async revokeInvite(id) {
      await client.request(`/identity/invites/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'include' });
    },
    async previewInvite(token) {
      const payload: unknown = await client.request('/identity/invites/accept/preview', {
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({ token }),
      });
      const body = rec(rec(payload).invite ?? rec(payload).data ?? payload);
      const org = rec(body.organization);
      const email = str(body.email);
      return {
        organizationName: str(body.organizationName) ?? str(org.name),
        organizationId: str(body.organizationId) ?? str(org.id),
        role: inviteRole(body.role),
        email,
        emailMasked: str(body.emailMasked) ?? str(body.maskedEmail) ?? maskEmail(email),
        expiresAt: str(body.expiresAt),
        googleAvailable: body.googleAvailable !== false,
      };
    },
    async acceptInvite(token, password, options) {
      const body: Record<string, string> = { token, password };
      const displayName = options?.displayName?.trim();
      if (displayName) body.displayName = displayName;
      if (options?.email) body.email = options.email;
      const payload: unknown = await client.request('/identity/invites/accept/password', {
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify(body),
      });
      return normalizeAccept(payload);
    },
    async startGoogleAccept(token, navigate = (url) => window.location.assign(url)) {
      // 1) Bind the invite to this browser (HttpOnly binding cookie).
      //    The dto carries providerId, not a sign-in URL.
      const start: unknown = await client.request('/identity/invites/accept/google/start', {
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({ token }),
      });
      const startBody = rec(rec(start).data ?? start);
      const direct = str(startBody.signInUrl) ?? str(startBody.url);
      if (direct) { navigate(direct); return; }
      // 2) Better Auth social sign-in; it answers with the Google URL
      //    and returns the browser to the google-complete route.
      const payload: unknown = await client.request('/api/auth/sign-in/social', {
        method: 'POST',
        credentials: 'include',
        body: JSON.stringify({
          provider: str(startBody.providerId) ?? 'google',
          callbackURL: `${window.location.origin}${GOOGLE_COMPLETE_PATH}`,
        }),
      });
      const body = rec(rec(payload).data ?? payload);
      const url = str(body.url);
      if (!url) throw new Error('Google sign-in did not return a redirect URL.');
      navigate(url);
    },
    async completeGoogleAccept() {
      const payload: unknown = await client.request('/identity/invites/accept/google/complete', {
        method: 'POST',
        credentials: 'include',
      });
      return normalizeAccept(payload);
    },
  };
}

/** Unauthenticated client for the public accept-invite page. */
export function publicIdentityApi(): IdentityApi {
  return createIdentityApi(new RelayApiClient({ baseUrl: getApiBaseUrl() }));
}

const INVITE_BASE = /^\/(?:accept-invite|invites\/accept|invite)\/?$/;
const INVITE_WITH_TOKEN = /^\/(?:accept-invite|invites\/accept|invite)\/([^/]+)\/?$/;

/** True for the invite-accept routes (not google-complete). */
export function isInvitePath(pathname: string): boolean {
  if (pathname === GOOGLE_COMPLETE_PATH || pathname === `${GOOGLE_COMPLETE_PATH}/`) return false;
  return INVITE_BASE.test(pathname) || INVITE_WITH_TOKEN.test(pathname);
}

export function isGoogleCompletePath(pathname: string): boolean {
  return pathname === GOOGLE_COMPLETE_PATH || pathname === `${GOOGLE_COMPLETE_PATH}/`;
}

/**
 * Invite token from the page URL. Canonical mail shape is the
 * fragment: `/invite#token=...`. Also supports the older shapes
 * `/accept-invite/:token`, `/invites/accept/:token`, `/invite/:token`
 * and `?token=` / `?inviteToken=` on the invite routes only.
 * `/accept-invite/google-complete` is never a token.
 */
export function inviteTokenFromLocation(
  pathname: string = window.location.pathname,
  search: string = window.location.search,
  hash: string = window.location.hash,
): string | null {
  if (!isInvitePath(pathname)) return null;
  const fromHash = new URLSearchParams(hash.replace(/^#/, '')).get('token');
  if (fromHash) return fromHash;
  const match = pathname.match(INVITE_WITH_TOKEN);
  if (match) {
    try { return decodeURIComponent(match[1]); } catch { return match[1]; }
  }
  const params = new URLSearchParams(search);
  return params.get('token') ?? params.get('inviteToken');
}

/** Same URL with every invite-token carrier removed. */
export function inviteUrlWithoutToken(
  pathname: string,
  search: string,
  hash: string,
): string {
  const path = INVITE_WITH_TOKEN.test(pathname) ? '/accept-invite' : pathname;
  const params = new URLSearchParams(search);
  params.delete('token');
  params.delete('inviteToken');
  const query = params.toString();
  const hashParams = new URLSearchParams(hash.replace(/^#/, ''));
  hashParams.delete('token');
  const rest = [...hashParams.entries()]
    .map(([key, value]) => (value === '' ? key : `${key}=${encodeURIComponent(value)}`))
    .join('&');
  return `${path}${query ? `?${query}` : ''}${rest ? `#${rest}` : ''}`;
}

/**
 * Remove the token from the address bar/history (replaceState, so
 * Back does not resurrect it). Call once after capturing the token.
 */
export function stripInviteTokenFromHistory(): void {
  const { pathname, search, hash } = window.location;
  const cleaned = inviteUrlWithoutToken(pathname, search, hash);
  if (cleaned !== `${pathname}${search}${hash}`) {
    window.history.replaceState(null, '', cleaned);
  }
}

export const ROLE_LABELS: Record<MemberRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  participant: 'Participant',
  monitor: 'Monitor',
};

export const ROLE_DESCRIPTIONS: Record<InviteRole, string> = {
  participant: 'Tham gia hội thoại được cấp quyền.',
  monitor: 'Chỉ xem các hội thoại được cấp quyền giám sát.',
  admin: 'Quản trị thành viên và cài đặt. Chỉ Owner mới mời được vai trò này.',
};
