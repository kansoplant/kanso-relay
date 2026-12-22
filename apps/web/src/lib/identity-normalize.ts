/**
 * Response normalization for the identity client (ES-21/22 split
 * from identity-api.ts): tolerant parsing of member/invite/
 * accept payloads into the typed shapes identity-api exports.
 */
import type {
  AcceptInviteResult, Invite, InviteRole, InviteStatus, Member,
  MemberRole,
} from './identity-api';

export type Rec = Record<string, unknown>;
export const rec = (v: unknown): Rec => (typeof v === 'object' && v !== null ? (v as Rec) : {});
export const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

export function rows(payload: unknown, key: string): Rec[] {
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

export function inviteRole(value: unknown): InviteRole {
  const role = normalizeRole(value);
  return role === 'owner' ? 'participant' : role;
}

export function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const [local, domain] = email.split('@');
  if (!domain) return email;
  return `${local.slice(0, 1)}***@${domain}`;
}

export function normalizeMember(row: Rec): Member {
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

export function normalizeInvite(row: Rec): Invite {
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

export function normalizeAccept(payload: unknown): AcceptInviteResult {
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

