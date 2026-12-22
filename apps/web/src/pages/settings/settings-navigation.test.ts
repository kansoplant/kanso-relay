/**
 * Settings navigation adapter (S1): canonical paths, role matrix,
 * capability/availability hiding, default/404/forbidden redirects.
 */
import { describe, expect, it } from 'vitest';
import {
  canEnterSettings, resolveSettingsPath, settingsPath,
  visibleSettingsSections,
} from './settings-navigation';

describe('visibleSettingsSections', () => {
  it('owner sees members/agents/security/audit; admin members+audit', () => {
    expect(visibleSettingsSections('owner').map((s) => s.id))
      .toEqual(['members', 'agents', 'security', 'audit']);
    expect(visibleSettingsSections('admin').map((s) => s.id))
      .toEqual(['members', 'audit']);
  });

  it('participant, monitor and no role see nothing', () => {
    expect(visibleSettingsSections('participant')).toEqual([]);
    expect(visibleSettingsSections('monitor')).toEqual([]);
    expect(visibleSettingsSections(null)).toEqual([]);
    expect(canEnterSettings('participant')).toBe(false);
    expect(canEnterSettings('monitor')).toBe(false);
    expect(canEnterSettings('admin')).toBe(true);
  });

  it('brand stays hidden while its slice is unbuilt, capability or not', () => {
    expect(visibleSettingsSections('owner', { brand: true })
      .map((s) => s.id))
      .toEqual(['members', 'agents', 'security', 'audit']);
  });
});

describe('resolveSettingsPath', () => {
  it('canonical section path resolves to the section', () => {
    expect(settingsPath('members')).toBe('/settings/members');
    expect(resolveSettingsPath('/settings/members', 'owner'))
      .toEqual({ kind: 'section', section: 'members' });
    expect(resolveSettingsPath('/settings/members', 'admin'))
      .toEqual({ kind: 'section', section: 'members' });
  });

  it('bare /settings redirects to default on desktop, menu on mobile', () => {
    expect(resolveSettingsPath('/settings', 'owner'))
      .toEqual({
        kind: 'redirect', to: '/settings/members', reason: 'default',
      });
    expect(resolveSettingsPath('/settings', 'owner', {}, true))
      .toEqual({ kind: 'menu' });
  });

  it('trailing slash canonicalises', () => {
    expect(resolveSettingsPath('/settings/members/', 'owner'))
      .toEqual({
        kind: 'redirect', to: '/settings/members', reason: 'canonical',
      });
  });

  it('unknown section and extra segments are 404 redirects', () => {
    expect(resolveSettingsPath('/settings/nope', 'owner'))
      .toEqual({
        kind: 'redirect', to: '/settings/members', reason: 'not-found',
      });
    expect(resolveSettingsPath('/settings/members/extra', 'owner'))
      .toEqual({
        kind: 'redirect', to: '/settings/members', reason: 'not-found',
      });
  });

  it('agents section resolves for owner (S2)', () => {
    expect(settingsPath('agents')).toBe('/settings/agents');
    expect(resolveSettingsPath('/settings/agents', 'owner'))
      .toEqual({ kind: 'section', section: 'agents' });
  });

  it('unbuilt sections are not-found, never a dead screen', () => {
    expect(resolveSettingsPath('/settings/brand', 'owner')).toEqual({
      kind: 'redirect', to: '/settings/members', reason: 'not-found',
    });
  });

  it('security is owner-only, audit owner+admin (S3a/S3b)', () => {
    expect(resolveSettingsPath('/settings/security', 'owner'))
      .toEqual({ kind: 'section', section: 'security' });
    expect(resolveSettingsPath('/settings/audit', 'owner'))
      .toEqual({ kind: 'section', section: 'audit' });
    expect(resolveSettingsPath('/settings/audit', 'admin'))
      .toEqual({ kind: 'section', section: 'audit' });
  });

  it('admin hitting an owner-only section is forbidden', () => {
    expect(resolveSettingsPath('/settings/agents', 'admin'))
      .toEqual({
        kind: 'redirect', to: '/settings/members', reason: 'forbidden',
      });
    expect(resolveSettingsPath('/settings/security', 'admin'))
      .toEqual({
        kind: 'redirect', to: '/settings/members', reason: 'forbidden',
      });
  });

  it('participant/monitor are forbidden from every settings path', () => {
    for (const role of ['participant', 'monitor'] as const) {
      expect(resolveSettingsPath('/settings', role, {}, true))
        .toEqual({ kind: 'redirect', to: '/', reason: 'forbidden' });
      expect(resolveSettingsPath('/settings/members', role))
        .toEqual({ kind: 'redirect', to: '/', reason: 'forbidden' });
    }
  });
});
