/**
 * Identity configuration from the environment (Slice 1, flag-gated;
 * Slice 4 mail transport + outbox keyring).
 *
 * IDENTITY_ENABLED defaults off: existing agent-token behaviour is
 * unchanged and no secret/Google/mail configuration is required.
 * When enabled, a signing secret and the outbox keyring are
 * mandatory. Password reset routes exist only when
 * IDENTITY_MAIL_ENABLED=true; delivery then goes through the
 * configured transport (`sink` discards, `smtp` sends for real via
 * env-only SMTP settings — Resend on trial, any SMTP provider by
 * configuration, spec slice4 §2.1). No account/DNS/cost is created
 * by configuration alone; the SMTP password is a secret and is
 * never logged or echoed in validation errors.
 *
 * Outbox keyring: IDENTITY_OUTBOX_KEY_ID labels the current
 * IDENTITY_OUTBOX_KEY; IDENTITY_OUTBOX_PREVIOUS_KEYS is a JSON map
 * of retired id -> 64-hex key kept only until queued payloads
 * under it drain (see invite-crypto.ts + operations doc).
 */
import {
  assertOutboxKeyring,
  DEFAULT_OUTBOX_KEY_ID,
  isValidOutboxKey,
  type OutboxKeyring,
} from './invite-crypto';

export type IdentityMailTransport = 'sink' | 'smtp';

export interface SmtpConfig {
  host: string;
  port: number;
  /** Implicit TLS (465). False = STARTTLS upgrade (587). */
  secure: boolean;
  user: string | null;
  password: string | null;
  /** Envelope/header From, e.g. `KANSO Relay <no-reply@mail.example>`. */
  from: string;
}

export interface IdentityConfig {
  enabled: boolean;
  secret: string;
  baseUrl: string;
  trustedOrigins: string[];
  googleClientId: string | null;
  googleClientSecret: string | null;
  mailEnabled: boolean;
  mailTransport: IdentityMailTransport;
  smtp: SmtpConfig | null;
  oauthProviderId: string | null;
  /** Current outbox key (hex); see outboxKeyring for rotation. */
  outboxKey: string | null;
  outboxKeyring: OutboxKeyring | null;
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

function parsePreviousKeys(
  raw: string | undefined,
): Record<string, string> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(
      'IDENTITY_OUTBOX_PREVIOUS_KEYS must be a JSON object of keyId to 64 hex chars');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      'IDENTITY_OUTBOX_PREVIOUS_KEYS must be a JSON object of keyId to 64 hex chars');
  }
  return parsed as Record<string, string>;
}

function loadSmtp(
  env: NodeJS.ProcessEnv,
  overrides: Partial<IdentityConfig>,
): SmtpConfig | null {
  if (overrides.smtp !== undefined) return overrides.smtp;
  const host = env.IDENTITY_SMTP_HOST;
  if (!host) return null;
  return {
    host,
    port: Number(env.IDENTITY_SMTP_PORT ?? 587),
    secure: envFlag(env.IDENTITY_SMTP_SECURE),
    user: env.IDENTITY_SMTP_USER ?? null,
    password: env.IDENTITY_SMTP_PASSWORD ?? null,
    from: env.IDENTITY_MAIL_FROM ?? '',
  };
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
  const outboxKey = overrides.outboxKey ?? env.IDENTITY_OUTBOX_KEY ?? null;
  const outboxKeyring: OutboxKeyring | null =
    overrides.outboxKeyring ??
    (outboxKey
      ? {
          currentKeyId:
            env.IDENTITY_OUTBOX_KEY_ID ?? DEFAULT_OUTBOX_KEY_ID,
          currentKey: outboxKey,
          previousKeys: parsePreviousKeys(
            env.IDENTITY_OUTBOX_PREVIOUS_KEYS),
        }
      : null);
  const transportRaw =
    overrides.mailTransport ?? env.IDENTITY_MAIL_TRANSPORT ?? 'sink';
  if (transportRaw !== 'sink' && transportRaw !== 'smtp') {
    throw new Error('IDENTITY_MAIL_TRANSPORT must be sink or smtp');
  }
  const config: IdentityConfig = {
    enabled,
    secret: overrides.secret ?? env.IDENTITY_SECRET ?? '',
    baseUrl,
    trustedOrigins: origins,
    googleClientId: overrides.googleClientId ?? env.GOOGLE_CLIENT_ID ?? null,
    googleClientSecret:
      overrides.googleClientSecret ?? env.GOOGLE_CLIENT_SECRET ?? null,
    mailEnabled: overrides.mailEnabled ?? envFlag(env.IDENTITY_MAIL_ENABLED),
    mailTransport: transportRaw,
    smtp: loadSmtp(env, overrides),
    oauthProviderId: overrides.oauthProviderId ?? ((overrides.googleClientId ?? env.GOOGLE_CLIENT_ID) ? 'google' : null),
    outboxKey: outboxKeyring?.currentKey ?? outboxKey,
    outboxKeyring,
  };
  if (enabled) validateIdentityConfig(config);
  return config;
}

const FROM_RE = /^(?:[^<>]+<)?[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+>?$/;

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
  if (!isValidOutboxKey(config.outboxKey) || !config.outboxKeyring) {
    throw new Error(
      'IDENTITY_OUTBOX_KEY (64 hex chars) is required when IDENTITY_ENABLED=true',
    );
  }
  assertOutboxKeyring(config.outboxKeyring);
  if ((config.googleClientId == null) !== (config.googleClientSecret == null)) {
    throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set together');
  }
  // Secrets are single-purpose: reuse across surfaces turns one leak
  // into every leak. Compare values, report only env names.
  const secrets: Array<[string, string | null]> = [
    ['IDENTITY_SECRET', config.secret],
    ['IDENTITY_OUTBOX_KEY', config.outboxKey],
    ['GOOGLE_CLIENT_SECRET', config.googleClientSecret],
    ['IDENTITY_SMTP_PASSWORD', config.smtp?.password ?? null],
  ];
  for (let i = 0; i < secrets.length; i++) {
    for (let j = i + 1; j < secrets.length; j++) {
      const [nameA, a] = secrets[i];
      const [nameB, b] = secrets[j];
      if (a && b && a === b) {
        throw new Error(`${nameA} and ${nameB} must be different secrets`);
      }
    }
  }
  if (config.mailTransport === 'smtp') {
    // Real delivery is an explicit pair: transport + mail enabled.
    // SMTP settings alone never silently start sending (or enable
    // password-reset routes) — fail closed on half-configuration.
    if (!config.mailEnabled) {
      throw new Error(
        'IDENTITY_MAIL_TRANSPORT=smtp requires IDENTITY_MAIL_ENABLED=true');
    }
    const smtp = config.smtp;
    if (!smtp?.host) {
      throw new Error('IDENTITY_SMTP_HOST is required for smtp transport');
    }
    if (!Number.isInteger(smtp.port) || smtp.port < 1 || smtp.port > 65535) {
      throw new Error('IDENTITY_SMTP_PORT must be a valid TCP port');
    }
    if ((smtp.user == null) !== (smtp.password == null)) {
      throw new Error(
        'IDENTITY_SMTP_USER and IDENTITY_SMTP_PASSWORD must be set together');
    }
    if (!FROM_RE.test(smtp.from.trim())) {
      throw new Error(
        'IDENTITY_MAIL_FROM must be an email address or Name <email>');
    }
  }
}
