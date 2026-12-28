/**
 * Human cookie-session client (M9 Slice 4).
 *
 * One credential kind per request: these calls send the HttpOnly
 * session cookie and NEVER a Bearer token (the server rejects
 * cookie+Bearer fail-closed). Landing/role/gate come from
 * GET /identity/routing — the client never infers authority.
 * Sign-in surfaces render only when GET /identity/sign-in-capabilities
 * says the server offers them (no dead forgot/Google buttons).
 */
import type {
  ActivityPage,
  CreateHumanThreadRequest,
  HumanRoutingCapabilityDto,
  IdentityCapabilitiesDto,
  PaginatedResponse,
  ThreadDto,
  ViewerConversationDto,
  ViewerMode,
} from '@kanso-relay/shared';
import { ApiError, getApiBaseUrl, RelayApiClient } from './api';
import {
  cancelDecisionWith, resolveDecisionWith,
} from './decision-api';
import {
  HumanChatApi, type AssetMessagePart,
  type SendHumanMessageInput, type SendMessageResponse,
} from './human-chat-api';

export type { HumanRoutingCapabilityDto, IdentityCapabilitiesDto };

export interface DeviceSession {
  sessionId: string;
  createdAt: string;
  expiresAt: string;
  updatedAt: string;
  ipAddress: string | null;
  userAgent: string | null;
  current: boolean;
  /** Gate A assurance for this session, when known server-side. */
  mfaVerifiedAt?: string | null;
  mfaMethod?: 'totp' | 'backup-code' | null;
  lastActivityAt?: string | null;
  locked?: boolean;
}

export interface TotpEnrollment {
  totpURI: string;
  backupCodes: string[];
}

const INCLUDE: RequestInit = { credentials: 'include' };

function post(body?: unknown): RequestInit {
  return {
    method: 'POST',
    credentials: 'include',
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

export class HumanSessionApi {
  private readonly client: RelayApiClient;
  private readonly chat: HumanChatApi;

  constructor(client?: RelayApiClient) {
    this.client = client ?? new RelayApiClient({ baseUrl: getApiBaseUrl() });
    this.chat = new HumanChatApi(this.client);
  }

  /** Public capabilities; identity off (404) = token login only. */
  async capabilities(): Promise<IdentityCapabilitiesDto> {
    try {
      return await this.client.request<IdentityCapabilitiesDto>(
        '/identity/sign-in-capabilities', INCLUDE);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        return {
          identityEnabled: false, mailEnabled: false,
          googleAvailable: false, viewerFallbackEnabled: true,
        };
      }
      throw err;
    }
  }

  /** Null when anonymous (401); other errors propagate (network ≠ logout). */
  async routing(): Promise<HumanRoutingCapabilityDto | null> {
    try {
      return await this.client.request<HumanRoutingCapabilityDto>(
        '/identity/routing', INCLUDE);
    } catch (err) {
      if (err instanceof ApiError && [401, 404].includes(err.status)) return null;
      throw err;
    }
  }

  /**
   * When TOTP is already enabled the library answers with a
   * two-factor challenge instead of a session; the caller must
   * collect a code and finish via verifySignInCode.
   */
  async signInEmail(
    email: string,
    password: string,
  ): Promise<{ twoFactorRequired: boolean }> {
    const payload = await this.client.request<{
      twoFactorRedirect?: boolean;
    }>('/api/auth/sign-in/email',
      post({ email: email.trim(), password }));
    return { twoFactorRequired: payload?.twoFactorRedirect === true };
  }

  /** Finish the email sign-in two-factor challenge (one code entry). */
  async verifySignInCode(
    code: string,
    method: 'totp' | 'backup-code',
  ): Promise<void> {
    await this.client.request('/identity/sign-in/verify-code',
      post({ code, method }));
  }

  /** Returns the Google URL to navigate to (server-issued). */
  async googleSignInUrl(callbackPath = '/'): Promise<string> {
    const payload = await this.client.request<{ url?: string }>(
      '/api/auth/sign-in/social',
      post({
        provider: 'google',
        callbackURL: `${window.location.origin}${callbackPath}`,
      }));
    if (!payload?.url) {
      throw new Error('Google sign-in did not return a redirect URL.');
    }
    return payload.url;
  }

  /** Generic by design: never reveals whether the email exists. */
  async requestPasswordReset(email: string): Promise<void> {
    await this.client.request('/api/auth/request-password-reset',
      post({
        email: email.trim(),
        redirectTo: `${window.location.origin}/reset-password`,
      }));
  }

  async resetPassword(token: string, newPassword: string): Promise<void> {
    await this.client.request('/api/auth/reset-password',
      post({ token, newPassword }));
  }

  async signOut(): Promise<void> {
    await this.client.request('/api/auth/sign-out', post({}));
  }

  /**
   * Start TOTP enrollment. Credential users must present their
   * password; Google-only users omit it (allowPasswordless).
   * Returns the otpauth URI + one-time backup codes.
   */
  async enableTotp(password?: string): Promise<TotpEnrollment> {
    const payload = await this.client.request<Partial<TotpEnrollment>>(
      '/api/auth/two-factor/enable',
      post(password ? { password } : {}));
    if (!payload?.totpURI || !Array.isArray(payload.backupCodes)) {
      throw new Error('TOTP enrollment did not return a secret.');
    }
    return { totpURI: payload.totpURI, backupCodes: payload.backupCodes };
  }

  /** Gate A: prove Relay TOTP once for this session. */
  async stepUp(code: string, method: 'totp' | 'backup-code'): Promise<void> {
    await this.client.request('/identity/step-up', post({ code, method }));
  }

  /** Soft-lock unlock after 60 minutes without genuine activity. */
  async unlock(code: string, method: 'totp' | 'backup-code'): Promise<void> {
    await this.client.request(
      '/identity/session/unlock', post({ code, method }));
  }

  /**
   * Genuine-activity heartbeat. Call only from real user input
   * (click/key/scroll), throttled; background polls must never
   * call this or the soft lock would never engage.
   */
  async activity(): Promise<void> {
    await this.client.request('/identity/session/activity', post({}));
  }

  /** Gate B: mint the one-shot action-bound confirmation. */
  async confirmSensitive(
    code: string,
    method: 'totp' | 'backup-code',
    action: string,
    payloadDigest: string,
  ): Promise<void> {
    await this.client.request('/identity/sensitive-confirmations',
      post({ code, method, action, payloadDigest }));
  }

  async listSessions(): Promise<DeviceSession[]> {
    const payload = await this.client.request<{ sessions: DeviceSession[] }>(
      '/identity/sessions', INCLUDE);
    return payload.sessions ?? [];
  }

  async revokeSession(sessionId: string): Promise<void> {
    await this.client.request(
      `/identity/sessions/${encodeURIComponent(sessionId)}/revoke`, post());
  }

  async revokeOtherSessions(): Promise<number> {
    const payload = await this.client.request<{ revoked: number }>(
      '/identity/sessions/revoke-others', post());
    return payload.revoked ?? 0;
  }

  listHumanThreads(
    mode: ViewerMode,
    query: { kind?: 'dm' | 'group'; limit?: number; offset?: number } = {},
  ): Promise<PaginatedResponse<ThreadDto>> {
    const params = new URLSearchParams({
      limit: String(query.limit ?? 50),
      offset: String(query.offset ?? 0),
    });
    if (query.kind) params.set('kind', query.kind);
    return this.client.request(
      `/human/${mode}?${params.toString()}`, INCLUDE);
  }

  getHumanConversation(
    mode: ViewerMode,
    threadId: string,
    query: { limit?: number; offset?: number } = {},
  ): Promise<ViewerConversationDto> {
    const params = new URLSearchParams({
      limit: String(query.limit ?? 50),
      offset: String(query.offset ?? 0),
    });
    return this.client.request(
      `/human/${mode}/${encodeURIComponent(threadId)}/messages?${params.toString()}`,
      INCLUDE);
  }

  /** Phase 1 endpoint: cookie Activity, same authz/audit as open. */
  listHumanActivity(
    mode: ViewerMode,
    threadId: string,
    query: { limit?: number; offset?: number } = {},
  ): Promise<ActivityPage> {
    const params = new URLSearchParams({
      limit: String(query.limit ?? 50),
      offset: String(query.offset ?? 0),
    });
    return this.client.request(
      `/human/${mode}/${encodeURIComponent(threadId)}/activity?${params.toString()}`,
      INCLUDE);
  }

  /** Create a DM/group thread (cookie only; Owner-only v0.1). */
  createHumanThread(
    input: CreateHumanThreadRequest,
  ): Promise<ThreadDto> {
    return this.chat.createThread(input);
  }

  /** Human-chat send (cookie only; see human-chat-api contract). */
  sendHumanMessage(
    threadId: string, input: SendHumanMessageInput,
  ): Promise<SendMessageResponse> {
    return this.chat.sendMessage(threadId, input);
  }

  /**
   * Decision-card resolve (cookie only, Messenger + Monitor):
   * the narrow Monitor write exception. Server re-checks
   * deciders, thread access/grant and expiry; see decision-api.
   */
  resolveDecision(
    threadId: string, decisionId: string,
    optionId: string, idempotencyKey: string,
  ): Promise<unknown> {
    return resolveDecisionWith((path, init) =>
      this.client.request(path, { ...init, credentials: 'include' }), '/human')(
      threadId, decisionId, optionId, idempotencyKey);
  }

  /** Decision-card cancel (cookie only; requester/Owner server-side). */
  cancelDecision(
    threadId: string, decisionId: string,
  ): Promise<unknown> {
    return cancelDecisionWith((path, init) =>
      this.client.request(path, { ...init, credentials: 'include' }), '/human')(
      threadId, decisionId);
  }

  /** Chunked attachment upload for a human-chat send. */
  uploadHumanAttachment(file: File): Promise<AssetMessagePart> {
    return this.chat.uploadAttachment(file);
  }

  async downloadHumanAsset(assetId: string): Promise<Blob> {
    const response = await fetch(
      `${getApiBaseUrl()}/human/assets/${encodeURIComponent(assetId)}/download`,
      { credentials: 'include' });
    if (!response.ok) {
      throw new ApiError('FORBIDDEN', response.status,
        'Không tải được tệp đính kèm.');
    }
    return response.blob();
  }
}

export function humanSessionApi(): HumanSessionApi {
  return new HumanSessionApi();
}

/** Reset token from `/reset-password#token=...` (fragment only). */
export function resetTokenFromLocation(
  hash: string = window.location.hash,
): string | null {
  return new URLSearchParams(hash.replace(/^#/, '')).get('token');
}

export function isResetPasswordPath(pathname: string): boolean {
  return pathname === '/reset-password' || pathname === '/reset-password/';
}

export function isForgotPasswordPath(pathname: string): boolean {
  return pathname === '/forgot-password' || pathname === '/forgot-password/';
}
