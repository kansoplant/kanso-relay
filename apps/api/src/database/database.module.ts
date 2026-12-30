import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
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

/**
 * DatabaseModule — module database duy nhất của KANSO Relay (M1).
 *
 * CONTRACT CỐ ĐỊNH: `app.module.ts` (worker khác) import `DatabaseModule`
 * từ `'./database/database.module'`. Không đổi tên file, tên class hay
 * đường dẫn import này.
 *
 * Cấu hình đọc từ biến môi trường (không hard-code credential, không
 * commit secret):
 * - `DATABASE_URL` (ưu tiên — dạng `postgres://user:pass@host:port/db`), hoặc
 * - `DATABASE_HOST` (mặc định `localhost`), `DATABASE_PORT` (mặc định `5432`),
 *   `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_NAME`.
 * - `DATABASE_SSL`: đặt `true` khi DB yêu cầu TLS (production).
 * - `DATABASE_LOGGING`: đặt `true` để bật log query (chỉ dùng khi debug;
 *   KHÔNG bật ở production vì log có thể chứa tham số nhạy cảm).
 *
 * `synchronize` luôn `false`: schema chỉ thay đổi qua migration có version
 * trong `src/database/migrations/` (TypeORM 0.3, `MigrationInterface`).
 */
@Module({
  imports: [
    TypeOrmModule.forRootAsync({
      useFactory: () => {
        const url = process.env.DATABASE_URL;
        return {
          type: 'postgres' as const,
          ...(url
            ? { url }
            : {
                host: process.env.DATABASE_HOST ?? 'localhost',
                port: Number(process.env.DATABASE_PORT ?? 5432),
                username: process.env.DATABASE_USER ?? 'kanso_relay',
                password: process.env.DATABASE_PASSWORD ?? '',
                database: process.env.DATABASE_NAME ?? 'kanso_relay',
              }),
          ssl:
            process.env.DATABASE_SSL === 'true'
              ? { rejectUnauthorized: false }
              : false,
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
          synchronize: false,
          migrationsRun: false,
          logging: process.env.DATABASE_LOGGING === 'true',
        };
      },
    }),
    TypeOrmModule.forFeature([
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
    ]),
  ],
  exports: [TypeOrmModule],
})
export class DatabaseModule {}
