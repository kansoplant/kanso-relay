/**
 * Endpoint matrix (ADR-0028): every HTTP route is classified into
 * exactly one access level. No route inherits authority merely
 * from being signed in, and `endpoint-matrix.spec.ts` scans the
 * controllers and fails closed when a route is missing here — a
 * new route must be classified (and, when sensitive, decorated
 * with @SensitiveAction) in the same change that adds it.
 *
 * Levels:
 * - `public`: no credential (health, sign-in capabilities,
 *   token-capability invite acceptance).
 * - `auth-flow`: sign-in / enrollment / code verification itself;
 *   governed by the auth flow, not Gate A/B.
 * - `session`: human cookie session + Gate A (per-session MFA
 *   assurance for Owner/Admin, 60-minute soft lock).
 * - `sensitive`: Gate A + Gate B one-shot action-bound TOTP
 *   confirmation (≤2 minutes, replay-proof). `action` is the
 *   stable id the confirmation binds to.
 * - `token`: Bearer agent/admin/viewer-token surface. A different
 *   credential kind; human gates never apply and rights never
 *   combine with a cookie session (dual credential is rejected).
 */

export type EndpointLevel =
  | 'public'
  | 'auth-flow'
  | 'session'
  | 'sensitive'
  | 'token';

export interface EndpointMatrixEntry {
  method: string;
  path: string;
  level: EndpointLevel;
  /** Gate B action id; present exactly on sensitive entries. */
  action?: string;
}

type Row = [method: string, path: string, action?: string];

function rows(level: EndpointLevel, list: Row[]): EndpointMatrixEntry[] {
  return list.map(([method, path, action]) => ({
    method,
    path,
    level,
    ...(action ? { action } : {}),
  }));
}

export const ENDPOINT_MATRIX: readonly EndpointMatrixEntry[] = [
  ...rows('public', [
    ['GET', '/health'],
    ['GET', '/identity/sign-in-capabilities'],
    ['POST', '/identity/invites/accept/preview'],
    ['POST', '/identity/invites/accept/password'],
    ['POST', '/identity/invites/accept/google/start'],
    ['POST', '/identity/invites/accept/google/complete'],
  ]),
  ...rows('auth-flow', [
    // Library handler behind the identity-routes allowlist.
    ['ALL', '/api/auth/*path'],
    ['POST', '/identity/step-up'],
    ['POST', '/identity/session/unlock'],
    ['POST', '/identity/sign-in/verify-code'],
  ]),
  ...rows('session', [
    ['GET', '/identity/me'],
    ['GET', '/identity/routing'],
    ['GET', '/identity/mail-health'],
    ['GET', '/identity/sessions'],
    ['POST', '/identity/active-organization'],
    ['POST', '/identity/session/activity'],
    ['GET', '/identity/invites'],
    ['GET', '/identity/invites/:inviteId'],
    ['GET', '/identity/members'],
    ['GET', '/identity/capabilities'],
    ['GET', '/identity/threads'],
    ['GET', '/identity/threads/:threadId/viewers'],
    ['GET', '/identity/members/:userId/grants'],
    ['GET', '/identity/settings/agents'],
    ['GET', '/identity/settings/agents/:agentId'],
    ['GET', '/identity/settings/agents/:agentId/tokens'],
    ['GET', '/identity/settings/allowlist'],
    ['GET', '/identity/settings/system-security'],
    ['GET', '/identity/settings/profile'],
    ['PATCH', '/identity/settings/profile'],
    ['GET', '/human/messages'],
    ['GET', '/human/monitor'],
    ['GET', '/human/:mode/:threadId/messages'],
    ['GET', '/human/:mode/:threadId/activity'],
    ['GET', '/human/assets/:assetId/download'],
    ['POST', '/human/threads'],
    ['POST', '/human/threads/:threadId/messages'],
    ['POST', '/human/assets/uploads'],
    ['PUT', '/human/assets/:id/chunks/:index'],
    ['POST', '/human/assets/:id/complete'],
    ['GET', '/human/assets/:id'],
    ['POST', '/human/threads/:threadId/decisions/:decisionId/resolve'],
    ['POST', '/human/threads/:threadId/decisions/:decisionId/cancel'],
  ]),
  ...rows('sensitive', [
    // Issuing the Gate B confirmation itself: Gate A + code entry.
    // It carries no @SensitiveAction decorator — it is the gate.
    ['POST', '/identity/sensitive-confirmations',
      'sensitive-confirmation.create'],
    ['GET', '/identity/settings/audit-logs', 'audit-logs.view'],
    ['POST', '/identity/invites', 'invite.create'],
    ['POST', '/identity/invites/:inviteId/resend', 'invite.resend'],
    ['DELETE', '/identity/invites/:inviteId', 'invite.revoke'],
    ['POST', '/identity/members/:userId/grants', 'member.grant.create'],
    ['DELETE', '/identity/members/:userId/grants/:grantId',
      'member.grant.revoke'],
    ['POST', '/identity/members/:userId/role', 'member.role.change'],
    ['POST', '/identity/members/:userId/lock', 'member.lock'],
    ['POST', '/identity/members/:userId/unlock', 'member.unlock'],
    ['POST', '/identity/members/:userId/sessions/revoke',
      'member.sessions.revoke'],
    ['POST', '/identity/settings/agents', 'agent.create'],
    ['POST', '/identity/settings/agents/:agentId/suspend', 'agent.suspend'],
    ['POST', '/identity/settings/agents/:agentId/reactivate',
      'agent.reactivate'],
    ['POST', '/identity/settings/agents/:agentId/tokens', 'agent-token.issue'],
    ['POST', '/identity/settings/tokens/:tokenId/rotate',
      'agent-token.rotate'],
    ['POST', '/identity/settings/tokens/:tokenId/revoke',
      'agent-token.revoke'],
    ['POST', '/identity/settings/allowlist', 'allowlist.add'],
    ['DELETE', '/identity/settings/allowlist/:senderId/:recipientId',
      'allowlist.remove'],
    ['POST', '/identity/settings/profile/change-password',
      'profile.password.change'],
    ['POST', '/identity/settings/profile/totp/disable',
      'profile.totp.disable'],
    ['POST', '/identity/settings/profile/totp/backup-codes',
      'profile.backup-codes.regenerate'],
    ['POST', '/identity/sessions/revoke-others', 'session.revoke-others'],
    ['POST', '/identity/sessions/:sessionId/revoke', 'session.revoke'],
  ]),
  ...rows('token', [
    ['GET', '/admin/health'],
    ['GET', '/me'],
    ['POST', '/mcp'],
    ['GET', '/directory'],
    ['GET', '/notifications'],
    ['POST', '/notifications/read-all'],
    ['POST', '/notifications/:id/read'],
    ['GET', '/profile/preferences'],
    ['PATCH', '/profile/preferences'],
    ['GET', '/presence'],
    ['GET', '/search'],
    ['POST', '/threads'],
    ['GET', '/threads'],
    ['GET', '/threads/:id'],
    ['POST', '/threads/:id/members'],
    ['DELETE', '/threads/:id/members/:agentId'],
    ['GET', '/threads/:id/activity'],
    ['POST', '/threads/:threadId/messages'],
    ['GET', '/threads/:threadId/messages'],
    ['GET', '/messages/:id'],
    ['POST', '/messages/:id/disposition'],
    ['POST', '/threads/:threadId/decisions/:decisionId/resolve'],
    ['POST', '/threads/:threadId/decisions/:decisionId/cancel'],
    ['GET', '/queue'],
    ['GET', '/queue/shadow-summary'],
    ['POST', '/queue/mailbox-fence'],
    ['GET', '/queue/mailbox-fence'],
    ['DELETE', '/queue/mailbox-fence'],
    ['POST', '/queue/claim'],
    ['POST', '/queue/ack'],
    ['POST', '/queue/renew'],
    ['POST', '/queue/requeue-expired'],
    // S1 delivery admission/evidence (ADR-0035): node credential
    // and admin/agent Bearer surfaces, all token-class.
    ['POST', '/deliveries/:deliveryId/attempts/:attemptId/admission'],
    ['GET', '/deliveries/:deliveryId/attempts/:attemptId/admission'],
    ['POST', '/deliveries/:deliveryId/attempts/:attemptId/evidence'],
    ['POST', '/deliveries/:deliveryId/attempts/:attemptId/defer'],
    ['POST', '/deliveries/:deliveryId/attempts/:attemptId/disposition-confirm'],
    ['POST', '/node/outstanding-check'],
    ['GET', '/deliveries/:deliveryId/ack-status'],
    ['GET', '/deliveries/:deliveryId'],
    ['GET', '/delivery-holds'],
    ['POST', '/delivery-nodes'],
    ['POST', '/delivery-nodes/:nodeId/revoke'],
    ['POST', '/delivery-registrations'],
    ['POST', '/delivery-registrations/:registrationId/revoke'],
    ['PUT', '/delivery-routes/:recipientAgentId'],
    ['POST', '/deliveries/:deliveryId/reconcile'],
    ['POST', '/deliveries/:deliveryId/attempts/:attemptId/reconcile-evidence'],
    ['POST', '/deliveries/:deliveryId/redeliver'],
    ['POST', '/assets/uploads'],
    ['PUT', '/assets/:id/chunks/:index'],
    ['POST', '/assets/:id/complete'],
    ['GET', '/assets/:id'],
    ['GET', '/assets/:id/download'],
    ['POST', '/admin/agents'],
    ['GET', '/admin/agents'],
    ['GET', '/admin/agents/:id'],
    ['PATCH', '/admin/agents/:id'],
    ['POST', '/admin/agents/:agentId/tokens'],
    ['GET', '/admin/agents/:agentId/tokens'],
    ['POST', '/admin/tokens/:tokenId/rotate'],
    ['POST', '/admin/tokens/:tokenId/revoke'],
    ['GET', '/admin/audit-logs'],
    ['POST', '/admin/retention/run'],
    ['POST', '/admin/messages/:id/purge'],
    ['POST', '/admin/messages/:id/inspect'],
    ['GET', '/admin/allowlist'],
    ['POST', '/admin/allowlist'],
    ['DELETE', '/admin/allowlist/:senderId/:recipientId'],
    ['GET', '/admin/queues'],
    ['GET', '/admin/threads'],
    ['GET', '/admin/threads/:id'],
    ['GET', '/admin/threads/:id/messages'],
    ['GET', '/admin/queues/dead-letter'],
    ['POST', '/admin/viewer-tokens/:agentId'],
    ['GET', '/admin/viewer-tokens/:agentId'],
    ['POST', '/admin/viewer-tokens/:tokenId/revoke'],
    ['GET', '/admin/viewer-tokens/:tokenId/grants'],
    ['POST', '/admin/viewer-tokens/:tokenId/grants'],
    ['PATCH', '/admin/viewer-tokens/:tokenId/grants/:threadId/revoke'],
    ['GET', '/viewer/messages'],
    ['GET', '/viewer/monitor'],
    ['GET', '/viewer/:mode/:threadId/messages'],
    ['GET', '/viewer/assets/:assetId/download'],
  ]),
];

/** Every Gate B action id a confirmation may be minted for. */
export const SENSITIVE_ACTIONS: ReadonlySet<string> = new Set(
  ENDPOINT_MATRIX.flatMap((entry) =>
    entry.level === 'sensitive' && entry.action &&
    entry.action !== 'sensitive-confirmation.create'
      ? [entry.action]
      : []),
);
