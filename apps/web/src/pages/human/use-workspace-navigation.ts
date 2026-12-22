/**
 * Workspace navigation adapter (M9 Settings S1): binds the human
 * workspace's local route state to the History API so Settings
 * deep-links, refresh and Back/Forward work. Canonical paths exist
 * for Settings sections (/settings/<menu>, see
 * settings-navigation.ts); Messages/Monitor/Profile keep the root
 * path with the route carried in history state, so Back returns
 * to the exact screen without inventing unchốt URLs for them.
 * Redirects (default/404/forbidden/canonical) use replaceState so
 * Back never lands on a URL that immediately redirects again.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { HumanRole } from '@kanso-relay/shared';
import {
  canEnterSettings, isSettingsPath, resolveSettingsPath,
  settingsPath, SETTINGS_BASE_PATH,
  type SettingsCapabilities, type SettingsSectionId,
} from '../settings/settings-navigation';

export type HumanRoute = 'messages' | 'monitor' | 'settings' | 'profile';

export interface WorkspaceNavigation {
  route: HumanRoute;
  /** Active Settings section; null = mobile menu list. */
  section: SettingsSectionId | null;
  isMobile: boolean;
  navigate: (route: HumanRoute) => void;
  navigateSection: (section: SettingsSectionId) => void;
  backToSettingsMenu: () => void;
}

interface NavState {
  route: HumanRoute;
  section: SettingsSectionId | null;
}

const MOBILE_QUERY = '(max-width: 767px)';

function readIsMobile(): boolean {
  return typeof window.matchMedia === 'function'
    && window.matchMedia(MOBILE_QUERY).matches;
}

interface Options {
  /** False while routing is still loading: never redirect yet. */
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

  const derive = useCallback((pathname: string, mobile: boolean,
    historyRoute?: unknown): { state: NavState; redirectTo?: string } => {
    const opts = optionsRef.current;
    if (isSettingsPath(pathname)) {
      const resolved = resolveSettingsPath(
        pathname, opts.role, opts.capabilities, mobile);
      if (resolved.kind === 'section') {
        return { state: { route: 'settings', section: resolved.section } };
      }
      if (resolved.kind === 'menu') {
        return { state: { route: 'settings', section: null } };
      }
      if (isSettingsPath(resolved.to)) {
        const target = resolveSettingsPath(
          resolved.to, opts.role, opts.capabilities, mobile);
        return {
          state: {
            route: 'settings',
            section: target.kind === 'section' ? target.section : null,
          },
          redirectTo: resolved.to,
        };
      }
      return {
        state: { route: opts.landing, section: null },
        redirectTo: resolved.to,
      };
    }
    const candidate = historyRoute as HumanRoute | undefined;
    const allowed = candidate === 'profile'
      || (candidate === 'messages' && opts.canMessages)
      || (candidate === 'monitor' && opts.canMonitor);
    return {
      state: { route: allowed ? candidate : opts.landing, section: null },
    };
  }, []);

  const [nav, setNav] = useState<NavState>(() =>
    derive(window.location.pathname, readIsMobile(),
      (window.history.state as { route?: unknown } | null)?.route).state);
  const navRef = useRef(nav);
  navRef.current = nav;
  // Until the user navigates, the URL is the source of truth: the
  // first render may precede the routing response (role unknown),
  // so re-derive when the role arrives instead of losing a
  // deep-link to the landing screen.
  const touchedRef = useRef(false);

  useEffect(() => {
    if (touchedRef.current || !ready) return;
    const { state, redirectTo } = derive(
      window.location.pathname, readIsMobile(),
      (window.history.state as { route?: unknown } | null)?.route);
    if (redirectTo && redirectTo !== window.location.pathname) {
      window.history.replaceState(state, '', redirectTo);
    }
    setNav((prev) => (prev.route === state.route
      && prev.section === state.section ? prev : state));
  }, [derive, ready, role]);

  useEffect(() => {
    const onPopState = (event: PopStateEvent) => {
      touchedRef.current = true;
      const { state, redirectTo } = derive(window.location.pathname,
        readIsMobile(),
        (event.state as { route?: unknown } | null)?.route);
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

  // Leaving the mobile menu list for a desktop viewport: the menu
  // column is always visible there, so land on the default section.
  useEffect(() => {
    if (isMobile || nav.route !== 'settings' || nav.section !== null) return;
    const { state, redirectTo } = derive(SETTINGS_BASE_PATH, false);
    if (redirectTo) window.history.replaceState(state, '', redirectTo);
    setNav(state);
  }, [isMobile, nav, derive]);

  // Role lost Settings access while it is open (downgrade/refresh).
  useEffect(() => {
    if (nav.route !== 'settings' || canEnterSettings(role)) return;
    const state: NavState = { route: landing, section: null };
    window.history.replaceState(state, '', '/');
    setNav(state);
  }, [nav.route, role, landing]);

  const push = useCallback((state: NavState, path: string) => {
    touchedRef.current = true;
    if (navRef.current.route === state.route
      && navRef.current.section === state.section
      && window.location.pathname === path) return;
    window.history.pushState(state, '', path);
    setNav(state);
  }, []);

  const navigate = useCallback((route: HumanRoute) => {
    if (route !== 'settings') {
      push({ route, section: null }, '/');
      return;
    }
    if (!canEnterSettings(optionsRef.current.role)) return;
    const mobile = readIsMobile();
    const { state, redirectTo } = derive(SETTINGS_BASE_PATH, mobile);
    push(state, redirectTo ?? SETTINGS_BASE_PATH);
  }, [derive, push]);

  const navigateSection = useCallback((section: SettingsSectionId) => {
    push({ route: 'settings', section }, settingsPath(section));
  }, [push]);

  const backToSettingsMenu = useCallback(() => {
    push({ route: 'settings', section: null }, SETTINGS_BASE_PATH);
  }, [push]);

  return {
    route: nav.route, section: nav.section, isMobile,
    navigate, navigateSection, backToSettingsMenu,
  };
}
