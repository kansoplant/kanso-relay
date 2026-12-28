/**
 * UI-parity adapter contract (Phase 0 inventory v0.2, Codex APPROVE).
 *
 * One shared workspace UI, two single-credential adapters:
 *  - viewer-token (kv_): Bearer only, credentials omitted;
 *  - human-cookie: session cookie only, never an Authorization header.
 * Rights never combine and there is no data/credential fallback
 * between adapters. The human adapter captures only the four
 * access primitives below (30s-flash fix Layer 2), never the
 * whole routing DTO, so a poll that returns a fresh routing
 * object with the same values keeps the adapter identity and
 * the workspace effects do not re-run. Observer management is
 * NOT part of this contract: it is a cookie identity surface
 * (OwnerObserverManager) that only exists in the human Owner
 * UI, so a kv_ session can
 * never borrow a browser cookie to manage observers.
 */
import type {
  ActivityPage, CreateHumanThreadRequest,
  HumanRoutingCapabilityDto, PaginatedResponse,
  SearchPage, ThreadDto, ViewerConversationDto, ViewerMode,
} from '@kanso-relay/shared';
import { ApiError } from './api';
import {
  cancelDecisionWith, resolveDecisionWith,
  type CancelDecisionFn, type ResolveDecisionFn,
} from './decision-api';
import type { HumanSessionApi } from './human-session-api';
import type {
  AssetMessagePart, SendHumanMessageInput, SendMessageResponse,
} from './human-chat-api';
import type { IdentityApi, ThreadViewer } from './identity-api';
import type {
  SettingsAgent, SettingsPage,
} from './settings-agents-api';
import {
  downloadViewerAsset, getViewerConversation, listThreadActivity,
  listViewerThreads, searchMetadata, type ViewerRelayApiClient,
} from './viewer-api';

export type { ViewerMode };
export type ThreadKindFilter = 'all' | 'dm' | 'group';

export interface WorkspaceCapabilities {
  transport: 'viewer-token' | 'human-cookie';
  canMessages: boolean;
  canMonitor: boolean;
  monitorScope: 'granted' | 'agent-agent-default' | 'none';
  activity: boolean;
  searchMetadata: boolean;
  /** Legacy Directory menu = metadata SearchPanel navigation. */
  searchNavigation: boolean;
  /** DirectoryController 403s viewer scope; no cookie endpoint. */
  directory: false;
  presence: false;
  unread: boolean;
  notifications: boolean;
  /** kv_: false. Human: true only with the cookie Owner manager. */
  observerManagement: boolean;
  /**
   * Human-cookie Messenger only, and only when the server
   * routing capability says this session may send. Monitor
   * and the kv_ viewer token are always read-only.
   */
  canSendMessage: boolean;
  /**
   * New-conversation entry (human-chat v0.1, Owner-only):
   * human-cookie Messenger with role owner and the server
   * send capability. Delegated admin/member, Monitor-only
   * and the kv_ viewer token are always false — no button.
   */
  canCreateConversation: boolean;
  readOnly: boolean;
}

export interface ConversationDataAdapter {
  capabilities(): Promise<WorkspaceCapabilities>;
  listThreads(
    mode: ViewerMode,
    q: { kind: ThreadKindFilter; limit: number; offset: number },
  ): Promise<PaginatedResponse<ThreadDto>>;
  getConversation(
    mode: ViewerMode, threadId: string,
    q: { limit: number; offset: number },
  ): Promise<ViewerConversationDto>;
  /**
   * isCurrent gates identity-loss side effects inside the client
   * (viewer onUnauthorized): a download that outlives its
   * workspace mount/identity must not drop a replacement session.
   */
  downloadAsset(
    assetId: string, opts?: { isCurrent?: () => boolean },
  ): Promise<Blob>;
  listActivity(
    mode: ViewerMode, threadId: string,
    q: { limit: number; offset: number },
  ): Promise<ActivityPage>;
  /** Token adapter only; absent on the human adapter (deferred). */
  searchMetadata?(q: string, limit: number): Promise<SearchPage>;
  /**
   * Human-cookie adapter only, present only when the server
   * capability allows sending; absent = no composer, no dead
   * send path on Monitor or the kv_ viewer token.
   */
  sendMessage?(
    threadId: string, input: SendHumanMessageInput,
  ): Promise<SendMessageResponse>;
  uploadAttachment?(file: File): Promise<AssetMessagePart>;
  /**
   * Decision-card writes (spec §4.8): present on both
   * transports, each with its own single credential. This is
   * Monitor's only write exception is choosing an option and
   * it is not a composer: the workspace withholds cancelDecision
   * in Monitor mode, the server DTO's can_resolve/can_cancel
   * gates the buttons, and the server re-checks access.
   */
  resolveDecision?: ResolveDecisionFn;
  cancelDecision?: CancelDecisionFn;
  // Deliberately no listThreadViewers/canManageViewers here.
}

/**
 * Cookie-only observer management for the human Owner UI.
 * canManageViewers is server-decided per thread+org+session;
 * callers must clear it on thread/session/org change. A failed
 * fetch only hides this surface — it never logs out a kv_ session.
 */
export interface OwnerObserverManager {
  listThreadViewers(threadId: string): Promise<{
    viewers: ThreadViewer[]; canManageViewers: boolean;
  }>;
  /** Underlying identity client for the shared observer dialogs. */
  identityApi: IdentityApi;
}

/**
 * Cookie-only new-conversation surface for the human Owner
 * UI (v0.1), beside the adapter like OwnerObserverManager:
 * the agent list is the Owner-only Settings endpoint
 * (limit/offset pages, tenant derived server-side) and
 * creation is POST /human/threads. Only constructed for the
 * Owner in the human workspace, so a kv_ session, delegated
 * admin/member or Monitor-only session never receives it;
 * the server re-checks the Owner role on both calls.
 */
export interface OwnerNewConversationManager {
  listAgents(page?: {
    limit?: number; offset?: number;
  }): Promise<SettingsPage<SettingsAgent>>;
  createThread(
    input: CreateHumanThreadRequest,
  ): Promise<ThreadDto>;
}

/** HTTP status of an adapter failure, when the server answered. */
export function adapterErrorStatus(err: unknown): number | null {
  return err instanceof ApiError ? err.status : null;
}

/** kv_ viewer-token adapter: Bearer only, no cookie authority. */
export function viewerTokenAdapter(
  api: ViewerRelayApiClient,
): ConversationDataAdapter {
  return {
    capabilities: async () => ({
      transport: 'viewer-token',
      canMessages: true,
      canMonitor: true,
      monitorScope: 'granted',
      activity: true,
      searchMetadata: true,
      searchNavigation: true,
      directory: false,
      presence: false,
      unread: true,
      notifications: true,
      observerManagement: false,
      canSendMessage: false,
      canCreateConversation: false,
      readOnly: true,
    }),
    listThreads: (mode, q) => listViewerThreads(api, mode, {
      kind: q.kind === 'all' ? undefined : q.kind,
      limit: q.limit, offset: q.offset,
    }),
    getConversation: (mode, threadId, q) =>
      getViewerConversation(api, mode, threadId, q),
    downloadAsset: (assetId, opts) => downloadViewerAsset(api, assetId, opts),
    listActivity: (_mode, threadId, q) =>
      listThreadActivity(api, threadId, q.limit, q.offset),
    searchMetadata: (q, limit) => searchMetadata(api, q, limit),
    // Bearer only; RelayApiClient omits cookies when tokened.
    resolveDecision: resolveDecisionWith(
      (path, init) => api.request(path, init)),
    cancelDecision: cancelDecisionWith(
      (path, init) => api.request(path, init)),
  };
}

/**
 * Minimal access config the human adapter actually captures.
 * Deliberately a Pick of the routing DTO: callers pass exactly
 * these primitives, never a cast partial routing object.
 */
export type HumanAdapterAccess = Pick<
  HumanRoutingCapabilityDto,
  'canMessages' | 'canSendMessage' | 'canMonitor'
  | 'monitorScope' | 'role'
>;

/**
 * Explicit access fingerprint for workspace security contexts:
 * any primitive change is a different context, even for the
 * same user, mode and thread.
 */
export function humanAccessFingerprint(
  access: HumanAdapterAccess,
): string {
  return [
    access.canMessages, access.canMonitor,
    access.monitorScope, access.role ?? '',
    access.canSendMessage,
  ].join(':');
}

/** Human cookie-session adapter: cookie only, server routing caps. */
export function humanCookieAdapter(
  api: HumanSessionApi,
  access: HumanAdapterAccess,
): ConversationDataAdapter {
  const canSendMessage = access.canMessages
    && access.canSendMessage;
  return {
    capabilities: async () => ({
      transport: 'human-cookie',
      canMessages: access.canMessages,
      canMonitor: access.canMonitor,
      monitorScope: access.monitorScope,
      activity: true,
      searchMetadata: false,
      searchNavigation: false,
      directory: false,
      presence: false,
      unread: false,
      notifications: false,
      observerManagement: access.role === 'owner',
      canSendMessage,
      canCreateConversation: access.role === 'owner'
        && canSendMessage,
      readOnly: !canSendMessage,
    }),
    listThreads: (mode, q) => api.listHumanThreads(mode, {
      kind: q.kind === 'all' ? undefined : q.kind,
      limit: q.limit, offset: q.offset,
    }),
    getConversation: (mode, threadId, q) =>
      api.getHumanConversation(mode, threadId, q),
    downloadAsset: (assetId) => api.downloadHumanAsset(assetId),
    listActivity: (mode, threadId, q) =>
      api.listHumanActivity(mode, threadId, q),
    // Cookie only, in Messenger and Monitor alike; the card
    // buttons stay gated by the server DTO (can_resolve).
    resolveDecision: (threadId, decisionId, optionId, key) =>
      api.resolveDecision(threadId, decisionId, optionId, key),
    cancelDecision: (threadId, decisionId) =>
      api.cancelDecision(threadId, decisionId),
    // searchMetadata absent: deferred, no dead control.
    ...(canSendMessage ? {
      sendMessage: (threadId: string, input: SendHumanMessageInput) =>
        api.sendHumanMessage(threadId, input),
      uploadAttachment: (file: File) =>
        api.uploadHumanAttachment(file),
    } : {}),
  };
}

/**
 * Build the cookie Owner observer manager, or null when the
 * identity client cannot list viewers. Only call this in the
 * human workspace — never inject it into the token workspace.
 */
export function ownerObserverManager(
  identityApi: IdentityApi,
): OwnerObserverManager | null {
  if (!identityApi.listThreadViewers) return null;
  const list = identityApi.listThreadViewers.bind(identityApi);
  return { identityApi, listThreadViewers: (id) => list(id) };
}
