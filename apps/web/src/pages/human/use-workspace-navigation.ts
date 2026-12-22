/**
 * Human workspace navigation (Settings S1 + visual V0/V1):
 * canonical URLs /messenger[/<id>], /monitor[/<id>],
 * /settings/<menu>, /profile (`/messenger`, not the `/messages`
 * API prefix). Reload/deep-link/Back-Forward restore mode +
 * thread; forbidden/unknown paths redirect (replace) to the
 * landing root without leaking metadata. Server checks access.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { HumanRole } from '@kanso-relay/shared';
import { conversationPath, parseConversationPath }
  from '@/lib/conversation-url';
import {
  canEnterSettings, settingsPath, SETTINGS_BASE_PATH,
  type SettingsCapabilities, type SettingsSectionId,
} from '../settings/settings-navigation';
import {
  deriveWorkspaceRoute, PROFILE_PATH,
  type HumanRoute, type NavState,
} from './workspace-navigation-derive';

export type { HumanRoute };
export interface WorkspaceNavigation {
  route: HumanRoute;
  section: SettingsSectionId | null;
  threadId: string | null;
  isMobile: boolean;
  navigate: (route: HumanRoute) => void;
  navigateSection: (section: SettingsSectionId) => void;
  backToSettingsMenu: () => void;
  selectThread: (
    threadId: string | null,
    options?: { replace?: boolean; mode?: 'messages' | 'monitor' }) => void;
  threadUnavailable: (threadId: string) => void;
}

const MOBILE_QUERY = '(max-width: 767px)';

function readIsMobile(): boolean {
  return typeof window.matchMedia === 'function'
    && window.matchMedia(MOBILE_QUERY).matches;
}

interface Options {
  ready: boolean;
  role: HumanRole | null;
  landing: 'messages' | 'monitor';
  canMessages: boolean;
  canMonitor: boolean;
  capabilities?: SettingsCapabilities;
}

export function useWorkspaceNavigation(options: Options): WorkspaceNavigation {
  const { ready, role, landing } = options;
  const [isMobile, setIsMobile] = useState(readIsMobile);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const derive = useCallback((pathname: string, mobile: boolean) =>
    deriveWorkspaceRoute(pathname, mobile, optionsRef.current), []);

  const [nav, setNav] = useState<NavState>(() =>
    derive(window.location.pathname, readIsMobile()).state);
  const navRef = useRef(nav);
  navRef.current = nav;
  // URL is source of truth until user navigates; re-derive when
  // routing arrives. Auto-select (replace) waits for that derive.
  const touchedRef = useRef(false);
  const derivedRef = useRef(false);

  useEffect(() => {
    if (touchedRef.current || !ready) return;
    const { state, redirectTo } = derive(
      window.location.pathname, readIsMobile());
    if (redirectTo && redirectTo !== window.location.pathname) {
      window.history.replaceState(state, '', redirectTo);
    }
    setNav((prev) => (prev.route === state.route
      && prev.section === state.section
      && prev.threadId === state.threadId ? prev : state));
    derivedRef.current = true;
  }, [derive, ready, role]);

  useEffect(() => {
    const onPopState = () => {
      touchedRef.current = true;
      const { state, redirectTo } = derive(
        window.location.pathname, readIsMobile());
      if (redirectTo && redirectTo !== window.location.pathname) {
        window.history.replaceState(state, '', redirectTo);
      }
      setNav(state);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [derive]);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia(MOBILE_QUERY);
    const onChange = () => setIsMobile(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  // Mobile menu list -> desktop: land on the default section.
  useEffect(() => {
    if (isMobile || nav.route !== 'settings' || nav.section !== null) return;
    const { state, redirectTo } = derive(SETTINGS_BASE_PATH, false);
    if (redirectTo) window.history.replaceState(state, '', redirectTo);
    setNav(state);
  }, [isMobile, nav, derive]);

  // Lost Settings/mode access while open: clear to landing root.
  useEffect(() => {
    const lostSettings = nav.route === 'settings' && !canEnterSettings(role);
    const lostMode = (nav.route === 'messages' && !options.canMessages)
      || (nav.route === 'monitor' && !options.canMonitor);
    if (!ready || (!lostSettings && !lostMode)) return;
    const state: NavState = { route: landing, section: null, threadId: null };
    window.history.replaceState(state, '', conversationPath(landing));
    setNav(state);
  }, [nav.route, role, landing, ready,
    options.canMessages, options.canMonitor]);

  const push = useCallback((state: NavState, path: string,
    replace = false) => {
    touchedRef.current = true;
    if (navRef.current.route === state.route
      && navRef.current.section === state.section
      && navRef.current.threadId === state.threadId
      && window.location.pathname === path) return;
    if (replace) window.history.replaceState(state, '', path);
    else window.history.pushState(state, '', path);
    setNav(state);
  }, []);

  const navigate = useCallback((route: HumanRoute) => {
    if (route === 'profile') {
      push({ route, section: null, threadId: null }, PROFILE_PATH);
      return;
    }
    if (route === 'messages' || route === 'monitor') {
      // Re-tap keeps thread; switching mode lands on list root.
      const threadId = navRef.current.route === route
        ? navRef.current.threadId : null;
      push({ route, section: null, threadId },
        conversationPath(route, threadId));
      return;
    }
    if (!canEnterSettings(optionsRef.current.role)) return;
    const mobile = readIsMobile();
    const { state, redirectTo } = derive(SETTINGS_BASE_PATH, mobile);
    push(state, redirectTo ?? SETTINGS_BASE_PATH);
  }, [derive, push]);

  const navigateSection = useCallback((section: SettingsSectionId) => {
    push({ route: 'settings', section, threadId: null },
      settingsPath(section));
  }, [push]);

  const backToSettingsMenu = useCallback(() => {
    push({ route: 'settings', section: null, threadId: null },
      SETTINGS_BASE_PATH);
  }, [push]);

  const selectThread = useCallback((
    threadId: string | null,
    selectOptions?: { replace?: boolean; mode?: 'messages' | 'monitor' },
  ) => {
    // Drop notifies before routing resolves, from a stale mode,
    // or for a mode without capability.
    const opts = optionsRef.current;
    if (!opts.ready) return;
    if (selectOptions?.replace && !derivedRef.current) return;
    const current = navRef.current;
    if (selectOptions?.mode && selectOptions.mode !== current.route) return;
    // Notify racing a redirect to another mode: stale screen.
    const urlMode = parseConversationPath(window.location.pathname)?.mode;
    if (urlMode && urlMode !== current.route) return;
    if (current.route === 'messages' && !opts.canMessages) return;
    if (current.route === 'monitor' && !opts.canMonitor) return;
    if (current.route !== 'messages' && current.route !== 'monitor') return;
    push(
      { route: current.route, section: null, threadId },
      conversationPath(current.route, threadId),
      selectOptions?.replace ?? false);
  }, [push]);

  const threadUnavailable = useCallback((threadId: string) => {
    if (navRef.current.threadId !== threadId) return;
    selectThread(null, { replace: true });
  }, [selectThread]);

  return {
    route: nav.route, section: nav.section, threadId: nav.threadId,
    isMobile, navigate, navigateSection, backToSettingsMenu,
    selectThread, threadUnavailable };

}
