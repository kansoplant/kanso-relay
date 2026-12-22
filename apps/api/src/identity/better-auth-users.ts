/**
 * Better Auth user-table access for Slice 2 (adapter-internal).
 *
 * This file is part of the identity adapter boundary: it is the
 * only place besides better-auth.adapter.ts that knows library
 * table/column names. PostgreSQL path runs on the caller's
 * transaction connection so invite acceptance is one transaction
 * across library + Relay tables; memory path reads/writes the
 * memory-adapter tables directly (tests only, simulated accounts).
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

/** Minimal pg surface (the bundled pg types omit query here). */
interface PgPoolLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: Row[] }>;
}
const asPool = (pool: Pool): PgPoolLike => pool as unknown as PgPoolLike;
import type {
  CreateInvitedUserInput,
  IdentityUserSummary,
} from './identity-provider';
import { normalizeEmail } from './identity.types';

export interface QueryHandle {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

type Row = Record<string, unknown>;
export type MemoryTables = Record<string, Row[]>;

function summary(user: Row, accounts: Row[]): IdentityUserSummary {
  return {
    userId: String(user.id),
    email: String(user.email),
    displayName: typeof user.name === 'string' ? user.name : null,
    emailVerified: user.emailVerified === true,
    totpVerified: user.twoFactorEnabled === true,
    providers: [...new Set(accounts.map((a) => String(a.providerId)))],
  };
}

export async function pgFindUserByEmail(
  pool: Pool,
  email: string,
): Promise<IdentityUserSummary | null> {
  const users = await asPool(pool).query(
    'SELECT * FROM "user" WHERE lower("email") = $1',
    [normalizeEmail(email)],
  );
  const user = users.rows[0] as Row | undefined;
  if (!user) return null;
  const accounts = await asPool(pool).query(
    'SELECT "providerId" FROM "account" WHERE "userId" = $1',
    [user.id],
  );
  return summary(user, accounts.rows as Row[]);
}

export async function pgListUsersByIds(
  pool: Pool,
  userIds: string[],
): Promise<IdentityUserSummary[]> {
  if (userIds.length === 0) return [];
  const users = await asPool(pool).query(
    'SELECT * FROM "user" WHERE "id" = ANY($1::text[])',
    [userIds],
  );
  const accounts = await asPool(pool).query(
    'SELECT "userId", "providerId" FROM "account" WHERE "userId" = ANY($1::text[])',
    [userIds],
  );
  const byUser = new Map<string, Row[]>();
  for (const account of accounts.rows as Row[]) {
    const list = byUser.get(String(account.userId)) ?? [];
    list.push(account);
    byUser.set(String(account.userId), list);
  }
  return (users.rows as Row[]).map((user) =>
    summary(user, byUser.get(String(user.id)) ?? []),
  );
}

/**
 * Create-or-reuse invited user on the acceptance transaction.
 * Row lock on the existing user serializes concurrent accepts for
 * the same email; the unique email index is the backstop.
 */
export async function pgCreateInvitedUserTx(
  handle: QueryHandle,
  input: CreateInvitedUserInput,
  hashPassword: (password: string) => Promise<string>,
): Promise<{ userId: string; created: boolean }> {
  const email = normalizeEmail(input.email);
  const found = (await handle.query(
    'SELECT "id" FROM "user" WHERE lower("email") = $1 FOR UPDATE',
    [email],
  )) as { rows?: Row[] } | Row[];
  const rows = Array.isArray(found) ? found : (found.rows ?? []);
  let userId = rows[0] ? String(rows[0].id) : null;
  let created = false;
  if (!userId) {
    userId = randomUUID();
    created = true;
    // Concurrent accepts of different invites for the same email:
    // ON CONFLICT waits for the other transaction, then we re-read
    // and reuse that user instead of failing on the unique index.
    const inserted = (await handle.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified",
         "image", "createdAt", "updatedAt", "twoFactorEnabled")
       VALUES ($1, $2, $3, true, NULL, now(), now(), false)
       ON CONFLICT ("email") DO NOTHING RETURNING "id"`,
      [userId, input.displayName, email],
    )) as { rows?: Row[] } | Row[];
    const insertedRows = Array.isArray(inserted)
      ? inserted : (inserted.rows ?? []);
    if (insertedRows.length === 0) {
      created = false;
      const reread = (await handle.query(
        'SELECT "id" FROM "user" WHERE lower("email") = $1 FOR UPDATE',
        [email],
      )) as { rows?: Row[] } | Row[];
      const rereadRows = Array.isArray(reread) ? reread : (reread.rows ?? []);
      userId = String(rereadRows[0].id);
    }
  }
  if (input.password) {
    const credential = (await handle.query(
      `SELECT "id" FROM "account"
        WHERE "userId" = $1 AND "providerId" = 'credential' FOR UPDATE`,
      [userId],
    )) as { rows?: Row[] } | Row[];
    const credentialRows = Array.isArray(credential)
      ? credential
      : (credential.rows ?? []);
    if (credentialRows.length === 0) {
      await handle.query(
        `INSERT INTO "account" ("id", "accountId", "providerId",
           "userId", "password", "createdAt", "updatedAt")
         VALUES ($1, $2, 'credential', $2, $3, now(), now())`,
        [randomUUID(), userId, await hashPassword(input.password)],
      );
    }
  }
  return { userId, created };
}

export function memoryFindUserByEmail(
  tables: MemoryTables,
  email: string,
): IdentityUserSummary | null {
  const normalized = normalizeEmail(email);
  const user = (tables.user ?? []).find(
    (u) => normalizeEmail(String(u.email)) === normalized,
  );
  if (!user) return null;
  return summary(
    user,
    (tables.account ?? []).filter((a) => a.userId === user.id),
  );
}

export function memoryListUsersByIds(
  tables: MemoryTables,
  userIds: string[],
): IdentityUserSummary[] {
  const wanted = new Set(userIds);
  return (tables.user ?? [])
    .filter((u) => wanted.has(String(u.id)))
    .map((user) =>
      summary(
        user,
        (tables.account ?? []).filter((a) => a.userId === user.id),
      ),
    );
}

/** Memory compensation: drop user + its accounts/sessions. */
export function memoryDeleteUser(tables: MemoryTables, userId: string): void {
  for (const table of ['user', 'account', 'session', 'twoFactor']) {
    if (!tables[table]) continue;
    // In place: the memory adapter may hold the array reference.
    const rows = tables[table];
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].id === userId || rows[i].userId === userId) rows.splice(i, 1);
    }
  }
}

/** Library internal adapter surface used for device sessions. */
export interface InternalSessions {
  listSessions(userId: string): Promise<SessionRowLike[]>;
  deleteSession(token: string): Promise<unknown>;
}

export interface SessionRowLike {
  id: string;
  token: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export async function listDeviceSessions(
  internal: InternalSessions,
  userId: string,
  currentSessionId: string,
): Promise<import('./identity-provider').DeviceSession[]> {
  const sessions = await internal.listSessions(userId);
  const now = Date.now();
  return sessions
    .filter((s) => new Date(s.expiresAt).getTime() > now)
    .map((s) => ({
      sessionId: s.id,
      createdAt: new Date(s.createdAt).toISOString(),
      expiresAt: new Date(s.expiresAt).toISOString(),
      updatedAt: new Date(s.updatedAt).toISOString(),
      ipAddress: s.ipAddress ?? null,
      userAgent: s.userAgent ?? null,
      current: s.id === currentSessionId,
    }));
}

export async function revokeDeviceSession(
  internal: InternalSessions,
  userId: string,
  sessionId: string,
): Promise<boolean> {
  const sessions = await internal.listSessions(userId);
  const target = sessions.find((s) => s.id === sessionId);
  if (!target) return false;
  await internal.deleteSession(target.token);
  return true;
}

export async function revokeOtherSessions(
  internal: InternalSessions,
  userId: string,
  currentSessionId: string,
): Promise<number> {
  const sessions = await internal.listSessions(userId);
  const others = sessions.filter((s) => s.id !== currentSessionId);
  for (const other of others) await internal.deleteSession(other.token);
  return others.length;
}

/**
 * S4: does a credential account with a password hash exist?
 * Presence only — the hash itself never leaves this boundary.
 */
export async function pgHasPassword(
  pool: Pool, userId: string,
): Promise<boolean> {
  const rows = await asPool(pool).query(
    `SELECT 1 AS ok FROM "account"
      WHERE "userId" = $1 AND "providerId" = 'credential'
        AND "password" IS NOT NULL LIMIT 1`,
    [userId],
  );
  return rows.rows.length > 0;
}

export function memoryHasPassword(
  tables: MemoryTables, userId: string,
): boolean {
  return (tables.account ?? []).some(
    (a) => String(a.userId) === userId &&
      String(a.providerId) === 'credential' &&
      typeof a.password === 'string' && a.password.length > 0,
  );
}
