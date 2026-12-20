/**
 * CLI: one-time Owner bootstrap (M9 Slice 4 runbook §5.2).
 *
 * Run on the server only, after migrations, with identity env set:
 *   BOOTSTRAP_OWNER_EMAIL=owner@example.com \
 *   BOOTSTRAP_OWNER_NAME="Owner" \
 *   pnpm --filter @kanso-relay/api bootstrap:owner
 *
 * The password is read from a hidden TTY prompt (twice), or from
 * stdin when piped — never from argv, env, or a log line. The
 * command self-disables once an Owner exists. Afterwards the Owner
 * signs in, enrolls TOTP and stores backup codes offline; Google
 * linking uses the same email. No account/DNS/cost is created.
 */
import { Pool } from 'pg';
import {
  bootstrapOwner,
  BootstrapRefusedError,
  type BootstrapDb,
} from './identity/bootstrap-owner';

function readHiddenLine(prompt: string): Promise<string> {
  return new Promise((resolve) => {
    const stdin = process.stdin;
    process.stderr.write(prompt);
    if (!stdin.isTTY) {
      let data = '';
      stdin.setEncoding('utf8');
      stdin.on('data', (chunk: string) => { data += chunk; });
      stdin.on('end', () => resolve(data.split('\n')[0] ?? ''));
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          process.stderr.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') process.exit(130);
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main(): Promise<void> {
  const email = process.env.BOOTSTRAP_OWNER_EMAIL ?? '';
  const displayName = process.env.BOOTSTRAP_OWNER_NAME ?? '';
  if (!email) {
    throw new BootstrapRefusedError('BOOTSTRAP_OWNER_EMAIL is required');
  }
  const password = await readHiddenLine('Owner password (hidden): ');
  if (password.length < 12) {
    throw new BootstrapRefusedError(
      'Owner password must be at least 12 characters');
  }
  if (process.stdin.isTTY) {
    const again = await readHiddenLine('Repeat Owner password: ');
    if (again !== password) {
      throw new BootstrapRefusedError('passwords do not match');
    }
  }
  const crypto = await import('better-auth/crypto');
  const passwordHash = await crypto.hashPassword(password);
  const url = process.env.DATABASE_URL;
  const pool = new Pool({
    ...(url
      ? { connectionString: url }
      : {
          host: process.env.DATABASE_HOST ?? 'localhost',
          port: Number(process.env.DATABASE_PORT ?? 5432),
          user: process.env.DATABASE_USER ?? 'kanso_relay',
          password: process.env.DATABASE_PASSWORD ?? 'kanso_relay',
          database: process.env.DATABASE_NAME ?? 'kanso_relay',
        }),
    ...(process.env.DATABASE_SSL === 'true'
      ? { ssl: { rejectUnauthorized: false } }
      : {}),
    max: 1,
  });
  // Bundled pg types omit connect/query here (see better-auth-users).
  const client = await (pool as unknown as {
    connect(): Promise<{
      query(sql: string, params?: unknown[]): Promise<unknown>;
      release(): void;
    }>;
  }).connect();
  try {
    const db: BootstrapDb = {
      query: async (sql, params) =>
        client.query(sql, params as never[]) as Promise<{
          rows: Array<Record<string, unknown>>;
        }>,
    };
    const { organizationId } = await bootstrapOwner(db, {
      email,
      displayName,
      passwordHash,
      organizationId: process.env.BOOTSTRAP_ORGANIZATION_ID || undefined,
    });
    process.stdout.write(
      `Owner bootstrapped in organization ${organizationId}. ` +
        'Sign in, enroll TOTP, store backup codes offline.\n');
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof BootstrapRefusedError
    ? err.message
    : 'bootstrap failed (see server logs; no partial Owner created)';
  process.stderr.write(`bootstrap-owner: ${message}\n`);
  process.exitCode = 1;
});
