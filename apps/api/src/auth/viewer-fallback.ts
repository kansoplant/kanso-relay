/**
 * kv_ viewer-token fallback kill switch (M9 Slice 4 cutover).
 *
 * States (runbook docs/m9/slice4-cutover-runbook.md §6):
 * - enabled (default): kv_ signs in to Monitor as before.
 * - disabled-but-recoverable: VIEWER_FALLBACK_ENABLED=false —
 *   server rejects kv_ at the next request, tokens/grants are NOT
 *   revoked, so re-enabling restores access without re-issue.
 * - temporary re-enable during the 7-day window: keep
 *   VIEWER_FALLBACK_ENABLED=false and set
 *   VIEWER_FALLBACK_REENABLE_UNTIL to an ISO timestamp at most
 *   24h ahead (enforced here, not only by runbook); access
 *   returns until that instant, then the switch closes itself —
 *   no forgotten-open fallback. A timestamp further than 24h
 *   out is rejected outright (fail closed), so a typo cannot
 *   reopen the fallback for days.
 * Final revocation after the window is a separate Owner-confirmed
 * step (revoke tokens/grants), never this flag alone.
 */
export function viewerFallbackEnabled(
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): boolean {
  const flag = env.VIEWER_FALLBACK_ENABLED;
  if (flag !== 'false' && flag !== '0') return true;
  const until = env.VIEWER_FALLBACK_REENABLE_UNTIL;
  if (!until) return false;
  const parsed = Date.parse(until);
  return Number.isFinite(parsed) && parsed > now &&
    parsed - now <= 24 * 60 * 60 * 1000;
}
