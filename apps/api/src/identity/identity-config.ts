/**
 * Identity configuration from the environment (Slice 1, flag-gated).
 *
 * IDENTITY_ENABLED defaults off: existing agent-token behaviour is
 * unchanged and no secret/Google/mail configuration is required.
 * When enabled, a signing secret is mandatory and password reset
 * stays disabled unless IDENTITY_MAIL_ENABLED=true (spec §8: no reset
 * links through logs; real mail delivery is a later Owner decision,
 * the only adapter today is the sink for simulated accounts).
 *
 * Slice 2 adds IDENTITY_OUTBOX_KEY (64 hex chars): the mail outbox
 * stores the invite action URL AES-256-GCM-encrypted under this key
 * (invite tokens themselves stay hash-only). Required when enabled
 * so an invite can never be created without a deliverable,
 * crash-safe mail row; see invite-crypto.ts.
 */
import { isValidOutboxKey } from './invite-crypto';

export interface IdentityConfig {
  enabled: boolean;
  secret: string;
  baseUrl: string;
  trustedOrigins: string[];
  googleClientId: string | null;
  googleClientSecret: string | null;
  mailEnabled: boolean;
  oauthProviderId: string | null;
  outboxKey: string | null;
}

export const IDENTITY_CONFIG = 'IDENTITY_CONFIG';

function envFlag(value: string | undefined): boolean {
  return value === 'true' || value === '1';
}

export function identityEnabledFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return envFlag(env.IDENTITY_ENABLED);
}

export function loadIdentityConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: Partial<IdentityConfig> = {},
): IdentityConfig {
  const enabled = overrides.enabled ?? identityEnabledFromEnv(env);
  const baseUrl = (
    overrides.baseUrl ??
    env.IDENTITY_BASE_URL ??
    'http://localhost:3000'
  ).replace(/\/$/, '');
  const origins = (
    overrides.trustedOrigins ??
    (env.IDENTITY_TRUSTED_ORIGINS ?? '')
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean)
  );
  if (origins.length === 0) {
    try {
      origins.push(new URL(baseUrl).origin);
    } catch {
      /* validated below when enabled */
    }
  }
  const config: IdentityConfig = {
    enabled,
    secret: overrides.secret ?? env.IDENTITY_SECRET ?? env.BETTER_AUTH_SECRET ?? '',
    baseUrl,
    trustedOrigins: origins,
    googleClientId: overrides.googleClientId ?? env.GOOGLE_CLIENT_ID ?? null,
    googleClientSecret:
      overrides.googleClientSecret ?? env.GOOGLE_CLIENT_SECRET ?? null,
    mailEnabled: overrides.mailEnabled ?? envFlag(env.IDENTITY_MAIL_ENABLED),
    oauthProviderId: overrides.oauthProviderId ?? ((overrides.googleClientId ?? env.GOOGLE_CLIENT_ID) ? 'google' : null),
    outboxKey: overrides.outboxKey ?? env.IDENTITY_OUTBOX_KEY ?? null,
  };
  if (enabled) validateIdentityConfig(config);
  return config;
}

export function validateIdentityConfig(config: IdentityConfig): void {
  if (config.secret.length < 32) {
    throw new Error(
      'IDENTITY_SECRET (min 32 chars) is required when IDENTITY_ENABLED=true',
    );
  }
  let url: URL;
  try {
    url = new URL(config.baseUrl);
  } catch {
    throw new Error('IDENTITY_BASE_URL must be a valid URL');
  }
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error('IDENTITY_BASE_URL must be https outside localhost');
  }
  if (!isValidOutboxKey(config.outboxKey)) {
    throw new Error(
      'IDENTITY_OUTBOX_KEY (64 hex chars) is required when IDENTITY_ENABLED=true',
    );
  }
  if ((config.googleClientId == null) !== (config.googleClientSecret == null)) {
    throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together');
  }
}
