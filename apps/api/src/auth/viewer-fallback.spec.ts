import { viewerFallbackEnabled } from './viewer-fallback';

const NOW = Date.parse('2026-12-20T00:00:00.000Z');
const HOUR = 3600_000;
const env = (until?: string): NodeJS.ProcessEnv => ({
  VIEWER_FALLBACK_ENABLED: 'false',
  ...(until ? { VIEWER_FALLBACK_REENABLE_UNTIL: until } : {}),
});
const at = (ms: number) => new Date(NOW + ms).toISOString();

describe('viewerFallbackEnabled kill switch', () => {
  it('defaults enabled; disabled without re-enable stays closed', () => {
    expect(viewerFallbackEnabled({}, NOW)).toBe(true);
    expect(viewerFallbackEnabled(env(), NOW)).toBe(false);
    expect(viewerFallbackEnabled(
      { VIEWER_FALLBACK_ENABLED: '0' }, NOW)).toBe(false);
  });

  it('temporary re-enable works inside the 24h window', () => {
    expect(viewerFallbackEnabled(env(at(HOUR)), NOW)).toBe(true);
    expect(viewerFallbackEnabled(env(at(24 * HOUR)), NOW)).toBe(true);
  });

  it('rejects re-enable timestamps beyond 24h (fail closed)', () => {
    expect(viewerFallbackEnabled(env(at(24 * HOUR + 1)), NOW)).toBe(false);
    expect(viewerFallbackEnabled(env(at(7 * 24 * HOUR)), NOW)).toBe(false);
  });

  it('rejects past or unparseable timestamps', () => {
    expect(viewerFallbackEnabled(env(at(-1)), NOW)).toBe(false);
    expect(viewerFallbackEnabled(env('not-a-date'), NOW)).toBe(false);
  });
});
