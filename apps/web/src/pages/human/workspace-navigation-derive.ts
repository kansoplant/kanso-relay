/**
 * Pure route derivation for the human workspace (visual
 * remediation V0): pathname + role/capabilities -> nav state and
 * canonical redirect. Kept separate from the History-API hook so
 * the URL contract is testable without a browser.
 */
import type { HumanRole } from '@kanso-relay/shared';
import {
  conversationPath, parseConversationPath,
} from '@/lib/conversation-url';
import {
  isSettingsPath, resolveSettingsPath,
  type SettingsCapabilities, type SettingsSectionId,
} from '../settings/settings-navigation';

export type HumanRoute = 'messages' | 'monitor' | 'settings' | 'profile';

export interface NavState {
  route: HumanRoute;
  section: SettingsSectionId | null;
  threadId: string | null;
}

export const PROFILE_PATH = '/profile';

export interface DeriveOptions {
  /** False while routing loads: keep the deep-link, validate later. */
  ready?: boolean;
  role: HumanRole | null;
  landing: 'messages' | 'monitor';
  canMessages: boolean;
  canMonitor: boolean;
  capabilities?: SettingsCapabilities;
}

export function deriveWorkspaceRoute(
pathname: string, mobile: boolean, opts: DeriveOptions,
): { state: NavState; redirectTo?: string } {
  const landingState: NavState = {
    route: opts.landing, section: null, threadId: null,
  };
  const landingPath = conversationPath(opts.landing);
  if (isSettingsPath(pathname)) {
    const resolved = resolveSettingsPath(
      pathname, opts.role, opts.capabilities, mobile);
    if (resolved.kind === 'section') {
      return {
        state: {
          route: 'settings', section: resolved.section, threadId: null,
        },
      };
    }
    if (resolved.kind === 'menu') {
      return { state: { route: 'settings', section: null, threadId: null } };
    }
    if (isSettingsPath(resolved.to)) {
      const target = resolveSettingsPath(
        resolved.to, opts.role, opts.capabilities, mobile);
      return {
        state: {
          route: 'settings',
          section: target.kind === 'section' ? target.section : null,
          threadId: null,
        },
        redirectTo: resolved.to,
      };
    }
    // Forbidden Settings: land on the canonical mode root.
    return { state: landingState, redirectTo: landingPath };
  }
  if (pathname === PROFILE_PATH) {
    return { state: { route: 'profile', section: null, threadId: null } };
  }
  const conversation = parseConversationPath(pathname);
  if (conversation) {
    const allowed = opts.ready === false
      || (conversation.mode === 'messages'
        ? opts.canMessages : opts.canMonitor);
    if (!allowed) return { state: landingState, redirectTo: landingPath };
    const canonical = conversationPath(
      conversation.mode, conversation.threadId);
    return {
      state: {
        route: conversation.mode, section: null,
        threadId: conversation.threadId,
      },
      redirectTo: canonical === pathname ? undefined : canonical,
    };
  }
  // Root and unknown paths canonicalise to the landing mode.
  return { state: landingState, redirectTo: landingPath };
}
