/**
 * Integration-test database helper (real PostgreSQL, scratch database
 * `kanso_relay_test` — NEVER `kanso_relay_dev`).
 *
 * Mirrors the pattern of Worker A's `test/auth-m2.e2e-spec.ts`: the
 * suite DROPS and RE-CREATES the scratch database in `beforeAll`
 * (from the `postgres` maintenance DB), runs the real versioned
 * migrations (never `synchronize`), and drops the database again in
 * `afterAll`. Override with `TEST_DATABASE_NAME` / `TEST_DATABASE_*`
 * when two suites must not share one scratch database.
 *
 * WARNING: two e2e suites sharing the same scratch database MUST NOT
 * run concurrently (jest default runs files in parallel) — each drops
 * the database the other is using. Run e2e suites with
 * `--runInBand`, or give each a distinct `TEST_DATABASE_NAME`.
 * Only simulated data is ever written here.
 */
import { DataSource } from 'typeorm';
import {
  Agent,
  AgentToken,
  Asset,
  MessageAsset,
  AllowlistEntry,
  AuditLog,
  Message,
  ProcessedEvent,
  QueueEntry,
  Thread,
  ThreadMember,
  ViewerToken,
  ViewerThreadGrant,
} from '../src/database/entities';
import { Init20261207210000 } from '../src/database/migrations/20261207210000-Init';
import { Allowlist20261207220000 } from '../src/database/migrations/20261207220000-Allowlist';
import { RenewalCount20261207233000 } from '../src/database/migrations/20261207233000-RenewalCount';
import { DmPairIndex20261208180000 } from '../src/database/migrations/20261208180000-DmPairIndex';
import { MessageExpiredAt20261212090000 } from '../src/database/migrations/20261212090000-MessageExpiredAt';
import { MessageContentFormat20261214220000 } from '../src/database/migrations/20261214220000-MessageContentFormat';
import { Assets20261216090000 } from '../src/database/migrations/20261216090000-Assets';
import { ViewerAccess20261216120000 } from '../src/database/migrations/20261216120000-ViewerAccess';
import { DirectoryDepartments20261217120000 } from '../src/database/migrations/20261217120000-DirectoryDepartments';
import { NotificationReads20261217130000 } from '../src/database/migrations/20261217130000-NotificationReads';
import { ProfilePreferences20261217140000 } from '../src/database/migrations/20261217140000-ProfilePreferences';
import { IdentityM9Slice120261218180000 } from '../src/database/migrations/20261218180000-IdentityM9Slice1';
import { IdentityM9Slice220261219120000 } from '../src/database/migrations/20261219120000-IdentityM9Slice2';
import { IdentityM9Slice320261219180000 } from '../src/database/migrations/20261219180000-IdentityM9Slice3';
import { IdentitySessionRevokeOperations20261219200000 } from '../src/database/migrations/20261219200000-IdentitySessionRevokeOperations';
import { IdentitySessionRevokeReconcile20261219210000 } from '../src/database/migrations/20261219210000-IdentitySessionRevokeReconcile';
import { IdentityM9Slice4Mail20261220100000 } from '../src/database/migrations/20261220100000-IdentityM9Slice4Mail';
import { AgentTitle20261225160000 } from '../src/database/migrations/20261225160000-AgentTitle';
import { MessageDispositions20261225210000 } from '../src/database/migrations/20261225210000-MessageDispositions';
import { HumanChatPrincipal20261227160000 } from '../src/database/migrations/20261227160000-HumanChatPrincipal';
import { DecisionCards20261228150000 } from '../src/database/migrations/20261228150000-DecisionCards';
import { DeliveryAdmissionEvidence20261229110000 } from '../src/database/migrations/20261229110000-DeliveryAdmissionEvidence';
import { MailboxFences20261230190000 } from '../src/database/migrations/20261230190000-MailboxFences';
import { StepEServerGates20261231170000 } from '../src/database/migrations/20261231170000-StepEServerGates';
import { RegistrationLaunchIdempotency20270101120000 } from '../src/database/migrations/20270101120000-RegistrationLaunchIdempotency';
import {
  Department,
  DepartmentMember,
  HumanInvite,
  HumanInviteGrant,
  HumanThreadGrant,
  IdentityInviteBinding,
  IdentityMailOutbox,
  NotificationRead,
  Organization,
  OrganizationMember,
  ProfilePreference,
  MessageDispositionRecord,
  DecisionCard,
  DecisionTombstone,
  DecisionIdempotency,
  DeliveryNode,
  DeliveryRegistration,
  DeliveryRouteOwnership,
  DeliveryAttempt,
  DeliveryEvidenceEvent,
  MailboxFence,
} from '../src/database/entities';

export const TEST_DB_HOST = process.env.TEST_DATABASE_HOST ?? 'localhost';
export const TEST_DB_PORT = Number(process.env.TEST_DATABASE_PORT ?? 5432);
export const TEST_DB_USER = process.env.TEST_DATABASE_USER ?? 'kanso_relay';
// Same fallback chain as test-env.ts: the documented dev default from
// .env.example. An empty-string fallback here used to break any suite
// that ran resetTestDb() before another suite had set DATABASE_PASSWORD
// (pg then failed with "client password must be a string").
export const TEST_DB_PASSWORD =
  process.env.TEST_DATABASE_PASSWORD ??
  process.env.DATABASE_PASSWORD ??
  'kanso_relay_dev_password';
export const TEST_DB_NAME =
  process.env.TEST_DATABASE_NAME ?? 'kanso_relay_test';

export const TEST_ENTITIES = [
  Department,
  DepartmentMember,
  NotificationRead,
  ProfilePreference,
  Organization,
  OrganizationMember,
  HumanInvite,
  HumanInviteGrant,
  HumanThreadGrant,
  IdentityMailOutbox,
  IdentityInviteBinding,
  Agent,
  AgentToken,
  Asset,
  MessageAsset,
  AllowlistEntry,
  Thread,
  ThreadMember,
  ViewerToken,
  ViewerThreadGrant,
  Message,
  QueueEntry,
  MessageDispositionRecord,
  ProcessedEvent,
  AuditLog,
  DecisionCard,
  DecisionTombstone,
  DecisionIdempotency,
  DeliveryNode,
  DeliveryRegistration,
  DeliveryRouteOwnership,
  DeliveryAttempt,
  DeliveryEvidenceEvent,
  MailboxFence,
];

export const TEST_MIGRATIONS = [
  Init20261207210000,
  Allowlist20261207220000,
  RenewalCount20261207233000,
  DmPairIndex20261208180000,
  MessageExpiredAt20261212090000,
  MessageContentFormat20261214220000,
  Assets20261216090000,
  ViewerAccess20261216120000,
  DirectoryDepartments20261217120000,
  NotificationReads20261217130000,
  ProfilePreferences20261217140000,
  IdentityM9Slice120261218180000,
  IdentityM9Slice220261219120000,
  IdentityM9Slice320261219180000,
  IdentitySessionRevokeOperations20261219200000,
  IdentitySessionRevokeReconcile20261219210000,
  IdentityM9Slice4Mail20261220100000,
  AgentTitle20261225160000,
  MessageDispositions20261225210000,
  HumanChatPrincipal20261227160000,
  DecisionCards20261228150000,
  DeliveryAdmissionEvidence20261229110000,
  MailboxFences20261230190000,
  StepEServerGates20261231170000,
  RegistrationLaunchIdempotency20270101120000,
];

export function testDbOptions(): {
  host: string;
  port: number;
  username: string;
  password: string;
  database: string;
} {
  return {
    host: TEST_DB_HOST,
    port: TEST_DB_PORT,
    username: TEST_DB_USER,
    password: TEST_DB_PASSWORD,
    database: TEST_DB_NAME,
  };
}

async function maintenanceDs(): Promise<DataSource> {
  const ds = new DataSource({
    type: 'postgres',
    host: TEST_DB_HOST,
    port: TEST_DB_PORT,
    username: TEST_DB_USER,
    password: TEST_DB_PASSWORD,
    database: 'postgres',
  });
  await ds.initialize();
  return ds;
}

async function dropTestDb(): Promise<void> {
  const maintenance = await maintenanceDs();
  try {
    await maintenance.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${TEST_DB_NAME}' AND pid <> pg_backend_pid()`,
    );
    await maintenance.query(`DROP DATABASE IF EXISTS "${TEST_DB_NAME}"`);
  } finally {
    await maintenance.destroy();
  }
}

/** Drop + re-create the scratch DB, then run the real migrations. */
export async function resetTestDb(): Promise<DataSource> {
  await dropTestDb();
  const maintenance = await maintenanceDs();
  try {
    await maintenance.query(`CREATE DATABASE "${TEST_DB_NAME}"`);
  } finally {
    await maintenance.destroy();
  }
  const ds = new DataSource({
    type: 'postgres',
    ...testDbOptions(),
    entities: TEST_ENTITIES,
    migrations: TEST_MIGRATIONS,
    synchronize: false,
  });
  await ds.initialize();
  await ds.runMigrations();
  return ds;
}

export { dropTestDb };
