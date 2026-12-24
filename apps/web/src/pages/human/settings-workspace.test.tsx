/**
 * Settings S1 in the human workspace: canonical deep-link/refresh,
 * Back/Forward via popstate, forbidden redirect for
 * Participant/Monitor, mobile gear + menu list + back button, and
 * no dead Dashboard/Directory/bell controls.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HumanAuthProvider } from '@/lib/human-auth';
import type {
  HumanRoutingCapabilityDto, IdentityCapabilitiesDto,
} from '@/lib/human-session-api';
import { HumanSessionApi } from '@/lib/human-session-api';
import { HumanWorkspace } from './HumanWorkspace';

vi.mock('@/lib/identity-api', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/identity-api')>();
  return {
    ...original,
    publicIdentityApi: () => ({
      listMembers: vi.fn(async () => ({
        members: [{
          id: 'u1', name: 'Owner One', email: 'owner@example.com',
          role: 'owner', joinedAt: '2026-12-01T00:00:00Z', isSelf: true,
        }],
        currentRole: 'owner', organizationName: 'KANSO',
      })),
      listInvites: vi.fn(async () => []),
    }),
  };
});

const CAPS: IdentityCapabilitiesDto = {
  identityEnabled: true, mailEnabled: true,
  googleAvailable: true, viewerFallbackEnabled: true,
};

function routing(
  overrides: Partial<HumanRoutingCapabilityDto> = {},
): HumanRoutingCapabilityDto {
  return {
    userId: 'u1', email: 'owner@example.test', displayName: 'Owner',
    organizationId: 'org-1', role: 'owner', gate: 'ok',
    landing: 'messages', canMessages: true, canMonitor: true,
    monitorScope: 'agent-agent-default', ...overrides,
  };
}

function fakeApi(route: HumanRoutingCapabilityDto) {
  return Object.assign(new HumanSessionApi(), {
    capabilities: vi.fn(async () => CAPS),
    routing: vi.fn(async () => route),
    signOut: vi.fn(async () => undefined),
    listHumanThreads: vi.fn(async () => ({
      data: [], total: 0, limit: 50, offset: 0,
    })),
    getHumanConversation: vi.fn(async () => {
      throw new Error('no thread');
    }),
    listHumanActivity: vi.fn(async () => ({
      data: [], total: 0, limit: 50, offset: 0,
    })),
  }) as HumanSessionApi;
}

function stubMobile(matches: boolean) {
  window.matchMedia = vi.fn((query: string) => ({
    matches, media: query, onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  })) as unknown as typeof window.matchMedia;
}

function setPath(path: string) {
  window.history.replaceState(null, '', path);
}

beforeEach(() => {
  stubMobile(false);
  setPath('/');
});

afterEach(() => {
  setPath('/');
});

describe('Settings S1 workspace navigation', () => {
  it('deep-link /settings/members opens members on refresh', async () => {
    setPath('/settings/members');
    render(
      <HumanAuthProvider api={fakeApi(routing())}>
        <HumanWorkspace />
      </HumanAuthProvider>);
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
    expect(window.location.pathname).toBe('/settings/members');
  });

  it('bare /settings on desktop redirects to the default section', async () => {
    setPath('/settings');
    render(
      <HumanAuthProvider api={fakeApi(routing())}>
        <HumanWorkspace />
      </HumanAuthProvider>);
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
    expect(window.location.pathname).toBe('/settings/members');
  });

  it('unknown section redirects to default instead of a dead screen', async () => {
    setPath('/settings/nope');
    render(
      <HumanAuthProvider api={fakeApi(routing())}>
        <HumanWorkspace />
      </HumanAuthProvider>);
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
    expect(window.location.pathname).toBe('/settings/members');
  });

  it('participant deep-link is forbidden: landing, no settings UI', async () => {
    setPath('/settings/members');
    render(
      <HumanAuthProvider api={fakeApi(routing({
        role: 'participant', canMonitor: false, monitorScope: 'none',
      }))}>
        <HumanWorkspace />
      </HumanAuthProvider>);
    expect(await screen.findByRole('heading', { name: 'Messenger' }))
      .toBeInTheDocument();
    expect(window.location.pathname).toBe('/messenger');
    expect(screen.queryByRole('button', { name: 'Cài đặt' }))
      .not.toBeInTheDocument();
    expect(screen.queryByText('Owner One')).not.toBeInTheDocument();
  });

  it('sidebar Cài đặt pushes canonical path; Back/Forward restore screens', async () => {
    render(
      <HumanAuthProvider api={fakeApi(routing())}>
        <HumanWorkspace />
      </HumanAuthProvider>);
    expect(await screen.findByRole('heading', { name: 'Messenger' }))
      .toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Cài đặt' })[0]);
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
    expect(window.location.pathname).toBe('/settings/members');

    await act(async () => { window.history.back(); });
    expect(await screen.findByRole('heading', { name: 'Messenger' }))
      .toBeInTheDocument();
    expect(window.location.pathname).toBe('/messenger');

    await act(async () => { window.history.forward(); });
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
    expect(window.location.pathname).toBe('/settings/members');
  });

  it('Dashboard/Danh bạ are Sắp có placeholders; no bell renders', async () => {
    render(
      <HumanAuthProvider api={fakeApi(routing())}>
        <HumanWorkspace />
      </HumanAuthProvider>);
    expect(await screen.findByRole('heading', { name: 'Messenger' }))
      .toBeInTheDocument();
    for (const name of ['Dashboard, sắp có, chưa mở',
      'Danh bạ, sắp có, chưa mở']) {
      const placeholder = screen.getByRole('button', { name });
      expect(placeholder).toHaveAttribute('aria-disabled', 'true');
      expect(placeholder).not.toBeDisabled();
      expect(placeholder.textContent).toContain('Sắp có');
    }
    expect(screen.queryByRole('button', { name: 'Thông báo' }))
      .not.toBeInTheDocument();
  });

  it('mobile gear opens menu list, section opens content, back returns', async () => {
    stubMobile(true);
    render(
      <HumanAuthProvider api={fakeApi(routing())}>
        <HumanWorkspace />
      </HumanAuthProvider>);
    expect(await screen.findByRole('heading', { name: 'Messenger' }))
      .toBeInTheDocument();
    const gears = screen.getAllByRole('button', { name: 'Cài đặt' });
    fireEvent.click(gears[gears.length - 1]);
    expect((await screen.findAllByRole('heading',
      { name: 'Cài đặt tổ chức' })).length).toBeGreaterThan(0);
    expect(window.location.pathname).toBe('/settings');

    const menus = screen.getAllByRole('button', { name: 'Thành viên' });
    fireEvent.click(menus[menus.length - 1]);
    expect((await screen.findAllByText('Owner One')).length).toBeGreaterThan(0);
    expect(window.location.pathname).toBe('/settings/members');

    fireEvent.click(screen.getByRole('button', { name: 'Quay lại danh sách Cài đặt' }));
    expect((await screen.findAllByRole('heading',
      { name: 'Cài đặt tổ chức' })).length).toBeGreaterThan(0);
    expect(window.location.pathname).toBe('/settings');
  });
});
