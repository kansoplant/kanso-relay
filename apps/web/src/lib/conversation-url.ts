/**
 * Canonical conversation URLs (visual remediation V0 contract,
 * Owner-approved Monitor/Messenger desktop+mobile 2026-12-22):
 *
 *   /messenger            Messenger list (mode=messages)
 *   /messenger/<threadId> Messenger thread
 *   /monitor              Monitor list
 *   /monitor/<threadId>   Monitor thread
 *
 * `/messenger`, not `/messages`: `/messages` is a Relay API prefix
 * proxied by nginx, so a reload/deep-link there would never reach
 * the SPA. The URL carries mode + threadId only — no metadata —
 * so an unknown or unauthorised threadId can be replaced with the
 * mode root without leaking anything. Reload, deep-link and
 * Back/Forward restore exactly the mode/thread in the URL; the
 * server still decides access per request.
 */
import type { ViewerMode } from '@kanso-relay/shared';

export interface ConversationLocation {
  mode: ViewerMode;
  threadId: string | null;
}

const MODE_SEGMENT: Record<ViewerMode, string> = {
  messages: 'messenger',
  monitor: 'monitor',
};

const SEGMENT_MODE: Record<string, ViewerMode> = {
  messenger: 'messages',
  monitor: 'monitor',
};

/** Thread ids are opaque; accept one safe path segment only. */
export function isValidThreadId(value: string): boolean {
  return value.length > 0 && value.length <= 128
    && !/[\s/\\?#]/.test(value);
}

export function conversationPath(
  mode: ViewerMode, threadId?: string | null,
): string {
  const base = `/${MODE_SEGMENT[mode]}`;
  return threadId && isValidThreadId(threadId)
    ? `${base}/${encodeURIComponent(threadId)}` : base;
}

/**
 * Parse a pathname into mode + threadId, or null when it is not a
 * conversation path. A malformed thread segment degrades to the
 * mode root (threadId null) rather than a dead screen.
 */
export function parseConversationPath(
  pathname: string,
): ConversationLocation | null {
  const segments = pathname.split('/').filter(Boolean);
  if (segments.length === 0 || segments.length > 2) return null;
  const mode = SEGMENT_MODE[segments[0]];
  if (!mode) return null;
  if (segments.length === 1) return { mode, threadId: null };
  let threadId: string;
  try {
    threadId = decodeURIComponent(segments[1]);
  } catch {
    return { mode, threadId: null };
  }
  return { mode, threadId: isValidThreadId(threadId) ? threadId : null };
}

export function isConversationPath(pathname: string): boolean {
  return parseConversationPath(pathname) !== null;
}
