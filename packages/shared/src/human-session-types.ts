/**
 * M9 Slice 4 human cookie-session routing contract (shared FE/BE).
 *
 * The server is the only authority for role, tenant and landing:
 * clients render from `HumanRoutingCapabilityDto` and never infer
 * authority from a token scope or a locally stored role. A request
 * carries exactly one credential kind — human session cookie XOR
 * Bearer token; both together are rejected fail-closed
 * (`dual_credential_rejected`), rights are never combined.
 */

/** Role inside one organization (M9 spec §3). Never a global field. */
export type HumanRole = 'owner' | 'admin' | 'participant' | 'monitor';

/** Workspace a signed-in human lands in after login. */
export type HumanLandingMode = 'messages' | 'monitor';

/**
 * Gate A state for the current session (ADR-0028). `ok` is
 * required before any content route; other values route the UI
 * to TOTP enrollment, one-time per-session code entry, a
 * locked-account notice, or the inactivity soft-lock overlay.
 */
export type HumanGateCode =
  | 'ok'
  | 'no_membership'
  | 'account_locked'
  | 'totp_enrollment_required'
  | 'step_up_required'
  | 'session_locked_inactivity';

/** Stable identityCode when a Gate B confirmation is needed. */
export const SENSITIVE_CONFIRMATION_IDENTITY_CODE =
  'sensitive_confirmation_required';

/**
 * How far the human's Monitor access reaches in the active tenant:
 * `agent-agent-default` is Owner-only (every agent–agent thread,
 * audited per open; human threads still need membership/grant),
 * `granted` is per-thread grants only, `none` while the gate blocks.
 */
export type HumanMonitorScope = 'agent-agent-default' | 'granted' | 'none';

/** GET /identity/routing response (cookie session only). */
export interface HumanRoutingCapabilityDto {
  userId: string;
  email: string;
  displayName: string | null;
  /** Active tenant the session is bound to; null without membership. */
  organizationId: string | null;
  role: HumanRole | null;
  gate: HumanGateCode;
  /** Server-decided landing workspace; null when no membership. */
  landing: HumanLandingMode | null;
  /** May open Messages (threads the human is a member of). */
  canMessages: boolean;
  /**
   * May send in Messenger threads they are a member of
   * (ADR-0033): authorized session, non-monitor role. The
   * server still checks membership/tenant on every send;
   * Monitor and viewer tokens never carry this capability.
   */
  canSendMessage: boolean;
  /** May open Monitor (granted threads, or Owner default scope). */
  canMonitor: boolean;
  monitorScope: HumanMonitorScope;
}

/** Landing rule (M9 spec §4.1): monitor → Monitor, everyone else → Messages. */
export function humanLandingForRole(role: HumanRole): HumanLandingMode {
  return role === 'monitor' ? 'monitor' : 'messages';
}

/** Stable identityCode for cookie+Bearer on one request (403). */
export const DUAL_CREDENTIAL_IDENTITY_CODE = 'dual_credential_rejected';

/**
 * GET /identity/sign-in-capabilities (public, no session): which sign-in
 * surfaces the server actually offers, so the login page never
 * renders a dead control — forgot-password only when mail is
 * enabled, Google only when configured, the kv_ token fallback
 * only while its kill switch is on. No secret/config detail.
 */
export interface IdentityCapabilitiesDto {
  identityEnabled: boolean;
  mailEnabled: boolean;
  googleAvailable: boolean;
  viewerFallbackEnabled: boolean;
}
