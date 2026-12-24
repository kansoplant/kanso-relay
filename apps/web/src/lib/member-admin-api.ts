/**
 * M9 Slice 3 member/grant administration client. Cookie-session
 * endpoints (credentials included on every call); capabilities come
 * from the server, never from token scope.
 */
import type { RelayApiClient } from './api';
import type { MemberRole } from './identity-api';

export interface MemberCapabilities {
  role: MemberRole;
  canManageMembers: boolean;
  canInviteAdmin: boolean;
  canManageGrants: boolean;
  delegatedGrantAdmin: boolean;
}

export interface ThreadOption {
  id: string;
  kind: 'dm' | 'group';
  title: string;
  memberCount: number;
  members: Array<{ agentId: string; handle: string; displayName: string | null }>;
  updatedAt: string;
}

export interface ThreadPage {
  threads: ThreadOption[];
  total: number;
  limit: number;
  offset: number;
}

export interface HumanGrant {
  id: string;
  userId: string;
  threadId: string;
  threadTitle: string | null;
  threadKind: 'dm' | 'group' | null;
  grantedByUserId: string | null;
  reason: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  active: boolean;
}

export interface ThreadViewer extends HumanGrant {
  email: string | null;
  displayName: string | null;
  role: MemberRole | null;
}

export interface MemberAdminApi {
  getCapabilities(): Promise<MemberCapabilities>;
  listGrantThreads(query: {
    query?: string; kind?: 'dm' | 'group' | 'all';
    limit?: number; offset?: number;
  }): Promise<ThreadPage>;
  listMemberGrants(userId: string): Promise<HumanGrant[]>;
  listThreadViewers(threadId: string): Promise<{
    viewers: ThreadViewer[]; canManageViewers: boolean;
  }>;
  createGrant(userId: string, body: {
    threadId: string; reason: string; expiresAt: string;
  }): Promise<HumanGrant>;
  revokeGrant(userId: string, grantId: string, body: {
    reason: string; acknowledgeLastGrant?: boolean;
  }): Promise<{ grant: HumanGrant; lastGrantRevoked: boolean }>;
  changeMemberRole(userId: string, role: Exclude<MemberRole, 'owner'>,
    reason?: string): Promise<void>;
  setMemberLocked(userId: string, locked: boolean, reason?: string): Promise<void>;
  revokeMemberSessions(userId: string, reason?: string): Promise<number>;
  stepUp(code: string, method?: 'totp' | 'backup-code'): Promise<void>;
  confirmSensitive(
    code: string, method: 'totp' | 'backup-code',
    action: string, payloadDigest: string,
  ): Promise<void>;
}

const enc = encodeURIComponent;

export function createMemberAdminApi(client: RelayApiClient): MemberAdminApi {
  const call = <T>(path: string, init: RequestInit = {}) =>
    client.request<T>(path, { credentials: 'include', ...init });
  const post = <T>(path: string, body: unknown) => call<T>(path, {
    method: 'POST', body: JSON.stringify(body ?? {}),
  });
  return {
    getCapabilities: () => call('/identity/capabilities'),
    listGrantThreads(query) {
      const params = new URLSearchParams();
      if (query.query) params.set('query', query.query);
      if (query.kind && query.kind !== 'all') params.set('kind', query.kind);
      params.set('limit', String(query.limit ?? 20));
      params.set('offset', String(query.offset ?? 0));
      return call(`/identity/threads?${params.toString()}`);
    },
    async listMemberGrants(userId) {
      const body = await call<{ grants: HumanGrant[] }>(
        `/identity/members/${enc(userId)}/grants`);
      return body.grants ?? [];
    },
    listThreadViewers: (threadId) =>
      call(`/identity/threads/${enc(threadId)}/viewers`),
    createGrant: (userId, body) =>
      post(`/identity/members/${enc(userId)}/grants`, body),
    revokeGrant: (userId, grantId, body) => call(
      `/identity/members/${enc(userId)}/grants/${enc(grantId)}`,
      { method: 'DELETE', body: JSON.stringify(body) }),
    async changeMemberRole(userId, role, reason) {
      await post(`/identity/members/${enc(userId)}/role`, { role, reason });
    },
    async setMemberLocked(userId, locked, reason) {
      await post(`/identity/members/${enc(userId)}/${locked ? 'lock' : 'unlock'}`,
        { reason });
    },
    async revokeMemberSessions(userId, reason) {
      const body = await post<{ revokedSessions: number }>(
        `/identity/members/${enc(userId)}/sessions/revoke`, { reason });
      return body.revokedSessions ?? 0;
    },
    async stepUp(code, method = 'totp') {
      await post('/identity/step-up', { code, method });
    },
    async confirmSensitive(code, method, action, payloadDigest) {
      await post('/identity/sensitive-confirmations', {
        code, method, action, payloadDigest,
      });
    },
  };
}

/** Vietnamese message for a stable identity error code. */
export function identityErrorMessage(err: unknown): string {
  const details = (err as { details?: { identityCode?: string } })?.details;
  switch (details?.identityCode) {
    case 'step_up_required': return 'Cần xác nhận lại bằng mã xác thực hai lớp.';
    case 'sensitive_confirmation_required':
      return 'Cần nhập mã xác thực hai lớp ngay tại thao tác này.';
    case 'session_locked_inactivity':
      return 'Phiên đã khóa mềm sau 60 phút không hoạt động. Nhập mã để mở khóa.';
    case 'totp_enrollment_required': return 'Cần thiết lập xác thực hai lớp trước.';
    case 'grant_forbidden': return 'Chỉ Chủ sở hữu mới cấp hoặc thu hồi quyền xem hội thoại.';
    case 'grant_self_forbidden': return 'Không thể tự cấp quyền xem cho chính mình.';
    case 'grant_already_active': return 'Người này đã có quyền xem hội thoại đó.';
    case 'monitor_grant_required': return 'Vai trò Chỉ xem cần ít nhất một hội thoại được cấp quyền xem.';
    case 'last_grant_confirmation_required': return 'Đây là quyền xem cuối cùng của thành viên Chỉ xem này.';
    case 'last_owner': return 'Không thể hạ vai hoặc khóa Chủ sở hữu cuối cùng.';
    case 'member_forbidden': return 'Vai trò của bạn không quản lý được thành viên này.';
    case 'member_locked': return 'Thành viên đang bị khoá.';
    case 'invite_already_pending': return 'Đã có lời mời đang chờ cho email này.';
    case 'already_member': return 'Email này đã là thành viên.';
    case 'settings_agents_forbidden': return 'Chỉ Chủ sở hữu mới quản lý được agent và mã.';
    case 'rate_limited': return 'Thao tác quá nhanh, vui lòng chờ một phút rồi thử lại.';
    default:
      return err instanceof Error ? err.message : 'Đã xảy ra lỗi.';
  }
}

export function isStepUpError(err: unknown): boolean {
  const code = (err as { details?: { identityCode?: string } })?.details?.identityCode;
  return code === 'step_up_required';
}

export interface SensitiveChallenge {
  action: string;
  payloadDigest: string;
}

/** Gate B challenge carried by a sensitive_confirmation_required error. */
export function sensitiveChallenge(err: unknown): SensitiveChallenge | null {
  const details = (err as {
    details?: {
      identityCode?: string; action?: string; payloadDigest?: string;
    };
  })?.details;
  if (details?.identityCode !== 'sensitive_confirmation_required' ||
      !details.action || !details.payloadDigest) {
    return null;
  }
  return { action: details.action, payloadDigest: details.payloadDigest };
}
