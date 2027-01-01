import 'reflect-metadata';
import { DataSource } from 'typeorm';
// Barrel import (thư mục `./entities` -> `index.js` sau khi build):
// chạy được vì output biên dịch là CommonJS (tsconfig `module:
// CommonJS`) và `apps/api/package.json` không đặt `"type": "module"`
// (trường `type` không kế thừa từ package.json gốc). Vì vậy migration
// biên dịch chạy bằng binary `typeorm` thường
// (`migration:run:prod`, dùng trong container runtime) mà không cần
// ts-node; script `migration:run` (TS source qua
// `typeorm-ts-node-commonjs`) chỉ dùng khi chạy từ source trên host/dev.
// Xem scripts migration:* trong package.json.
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
  MessageDispositionRecord,
  Thread,
  ThreadMember,
  ViewerToken,
  ViewerThreadGrant,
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
  DecisionCard,
  DecisionTombstone,
  DecisionIdempotency,
  DeliveryNode,
  DeliveryRegistration,
  DeliveryRouteOwnership,
  DeliveryAttempt,
  DeliveryEvidenceEvent,
  MailboxFence,
} from './entities';
import { Init20261207210000 } from './migrations/20261207210000-Init';
import { Allowlist20261207220000 } from './migrations/20261207220000-Allowlist';
import { RenewalCount20261207233000 } from './migrations/20261207233000-RenewalCount';
import { DmPairIndex20261208180000 } from './migrations/20261208180000-DmPairIndex';
import { MessageExpiredAt20261212090000 } from './migrations/20261212090000-MessageExpiredAt';
import { MessageContentFormat20261214220000 } from './migrations/20261214220000-MessageContentFormat';
import { Assets20261216090000 } from './migrations/20261216090000-Assets';
import { ViewerAccess20261216120000 } from './migrations/20261216120000-ViewerAccess';
import { DirectoryDepartments20261217120000 } from './migrations/20261217120000-DirectoryDepartments';
import { NotificationReads20261217130000 } from './migrations/20261217130000-NotificationReads';
import { ProfilePreferences20261217140000 } from './migrations/20261217140000-ProfilePreferences';
import { IdentityM9Slice120261218180000 } from './migrations/20261218180000-IdentityM9Slice1';
import { IdentityM9Slice220261219120000 } from './migrations/20261219120000-IdentityM9Slice2';
import { IdentityM9Slice320261219180000 } from './migrations/20261219180000-IdentityM9Slice3';
import { IdentitySessionRevokeOperations20261219200000 } from './migrations/20261219200000-IdentitySessionRevokeOperations';
import { IdentitySessionRevokeReconcile20261219210000 } from './migrations/20261219210000-IdentitySessionRevokeReconcile';
import { IdentityM9Slice4Mail20261220100000 } from './migrations/20261220100000-IdentityM9Slice4Mail';
import { AgentTitle20261225160000 } from './migrations/20261225160000-AgentTitle';
import { MessageDispositions20261225210000 } from './migrations/20261225210000-MessageDispositions';
import { HumanChatPrincipal20261227160000 } from './migrations/20261227160000-HumanChatPrincipal';
import { DecisionCards20261228150000 } from './migrations/20261228150000-DecisionCards';
import { DeliveryAdmissionEvidence20261229110000 } from './migrations/20261229110000-DeliveryAdmissionEvidence';
import { MailboxFences20261230190000 } from './migrations/20261230190000-MailboxFences';
import { StepEServerGates20261231170000 } from './migrations/20261231170000-StepEServerGates';
import { RegistrationLaunchIdempotency20270101120000 } from './migrations/20270101120000-RegistrationLaunchIdempotency';

/**
 * DataSource dùng cho TypeORM CLI (migration:run / migration:revert).
 *
 * Chỉ dùng cho tooling — code ứng dụng dùng `DatabaseModule` thay vì file
 * này. Cấu hình đọc từ biến môi trường, cùng quy tắc với `DatabaseModule`:
 * `DATABASE_URL` được ưu tiên, nếu không dùng `DATABASE_HOST/PORT/USER/
 * PASSWORD/NAME`. Không hard-code credential, không commit secret.
 *
 * Chạy bằng: `pnpm --filter @kanso-relay/api migration:run`
 * (xem scripts trong `apps/api/package.json`).
 */
const url = process.env.DATABASE_URL;

export const AppDataSource = new DataSource({
  type: 'postgres',
  ...(url
    ? { url }
    : {
        host: process.env.DATABASE_HOST ?? 'localhost',
        port: Number(process.env.DATABASE_PORT ?? 5432),
        username: process.env.DATABASE_USER ?? 'kanso_relay',
        password: process.env.DATABASE_PASSWORD ?? 'change-me-dev-only',
        database: process.env.DATABASE_NAME ?? 'kanso_relay_dev',
      }),
  entities: [
    Agent,
    AgentToken,
    Asset,
    MessageAsset,
    AllowlistEntry,
    Thread,
    ThreadMember,
    ViewerToken,
    ViewerThreadGrant,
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
  ],
  migrations: [Init20261207210000, Allowlist20261207220000, RenewalCount20261207233000, DmPairIndex20261208180000, MessageExpiredAt20261212090000, MessageContentFormat20261214220000, Assets20261216090000, ViewerAccess20261216120000, DirectoryDepartments20261217120000, NotificationReads20261217130000, ProfilePreferences20261217140000, IdentityM9Slice120261218180000, IdentityM9Slice220261219120000, IdentityM9Slice320261219180000, IdentitySessionRevokeOperations20261219200000, IdentitySessionRevokeReconcile20261219210000, IdentityM9Slice4Mail20261220100000, AgentTitle20261225160000, MessageDispositions20261225210000, HumanChatPrincipal20261227160000, DecisionCards20261228150000, DeliveryAdmissionEvidence20261229110000, MailboxFences20261230190000, StepEServerGates20261231170000, RegistrationLaunchIdempotency20270101120000],
  synchronize: false,
  logging: process.env.DATABASE_LOGGING === 'true',
});
