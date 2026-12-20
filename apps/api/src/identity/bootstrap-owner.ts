/**
 * One-time Owner bootstrap (M9 Slice 4 runbook §5.2).
 *
 * Sign-up is invite-only and invites can never create an Owner, so
 * the first Owner is created by this server-side command only —
 * never an HTTP endpoint, never a role from a client. One
 * transaction: user + credential account + Owner membership +
 * audit row. Self-disabling: refuses when the organization already
 * has an Owner membership, and refuses an email that already has
 * an account (no silent takeover/promotion of an existing user).
 * The password arrives pre-hashed from the CLI (hidden prompt,
 * never argv/log); this module never sees or logs it.
 */
import { randomUUID } from 'node:crypto';
import { DEFAULT_ORGANIZATION_ID, normalizeEmail } from './identity.types';

export interface BootstrapDb {
  query(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export class BootstrapRefusedError extends Error {}

export interface BootstrapOwnerInput {
  email: string;
  displayName: string;
  /** Better Auth password hash, computed by the CLI. */
  passwordHash: string;
  organizationId?: string;
}

export async function bootstrapOwner(
  db: BootstrapDb,
  input: BootstrapOwnerInput,
): Promise<{ userId: string; organizationId: string }> {
  const email = normalizeEmail(input.email);
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new BootstrapRefusedError('BOOTSTRAP_OWNER_EMAIL is not an email');
  }
  const organizationId = input.organizationId ?? DEFAULT_ORGANIZATION_ID;
  await db.query('BEGIN');
  try {
    // Serialize concurrent bootstrap attempts; the checks below
    // then decide exactly once.
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtext('kanso-bootstrap-owner'))");
    const org = await db.query(
      'SELECT "id" FROM "organizations" WHERE "id" = $1',
      [organizationId]);
    if (org.rows.length === 0) {
      throw new BootstrapRefusedError(
        'organization not found — run migrations first');
    }
    const owners = await db.query(
      `SELECT "id" FROM "organization_members"
        WHERE "organization_id" = $1 AND "role" = 'owner' LIMIT 1`,
      [organizationId]);
    if (owners.rows.length > 0) {
      throw new BootstrapRefusedError(
        'an Owner already exists — bootstrap is disabled');
    }
    const existing = await db.query(
      'SELECT "id" FROM "user" WHERE lower("email") = $1',
      [email]);
    if (existing.rows.length > 0) {
      throw new BootstrapRefusedError(
        'email already has an account — refusing to promote it');
    }
    const userId = randomUUID();
    await db.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified",
         "image", "createdAt", "updatedAt", "twoFactorEnabled")
       VALUES ($1, $2, $3, true, NULL, now(), now(), false)`,
      [userId, input.displayName || email, email]);
    await db.query(
      `INSERT INTO "account" ("id", "accountId", "providerId",
         "userId", "password", "createdAt", "updatedAt")
       VALUES ($1, $2, 'credential', $2, $3, now(), now())`,
      [randomUUID(), userId, input.passwordHash]);
    await db.query(
      `INSERT INTO "organization_members"
         ("organization_id", "user_id", "role", "status")
       VALUES ($1, $2, 'owner', 'active')`,
      [organizationId, userId]);
    await db.query(
      `INSERT INTO "audit_logs"
         ("actor", "action", "target_type", "target_id", "metadata",
          "tenant_id")
       VALUES ('system', 'identity.owner_bootstrap', 'user', $1,
               $2::jsonb, $3)`,
      [userId, JSON.stringify({ role: 'owner' }), organizationId]);
    await db.query('COMMIT');
    return { userId, organizationId };
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}
