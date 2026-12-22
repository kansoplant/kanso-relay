import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AuditLog } from '../database/entities/audit-log.entity';
import { ValidationError } from '../common/errors';
import { AuditService, sanitizeAuditMetadata } from './audit.service';

describe('AuditService', () => {
  let service: AuditService;
  let repo: {
    create: jest.Mock;
    save: jest.Mock;
    findAndCount: jest.Mock;
    createQueryBuilder: jest.Mock;
  };

  const row = {
    id: 'audit-1',
    actor: 'muse-hanah',
    actorAgentId: 'agent-1',
    action: 'token.issue',
    targetType: 'token',
    targetId: 'token-1',
    metadata: { scope: 'messaging' },
    createdAt: new Date('2026-12-07T00:00:00.000Z'),
  };

  beforeEach(async () => {
    repo = {
      create: jest.fn((v: unknown) => v),
      save: jest.fn(async (v: unknown) => ({ ...(v as object), id: 'audit-1', createdAt: new Date() })),
      findAndCount: jest.fn().mockResolvedValue([[row], 1]),
      createQueryBuilder: jest.fn(),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuditService,
        { provide: getRepositoryToken(AuditLog), useValue: repo },
      ],
    }).compile();
    service = module.get<AuditService>(AuditService);
  });

  describe('sanitizeAuditMetadata', () => {
    it('drops secret/content keys at any depth', () => {
      const cleaned = sanitizeAuditMetadata({
        reason: 'rotation',
        token: 'kr_secret-plaintext',
        nested: { text: 'hello', scope: 'messaging' },
        tokenHash: 'abc',
      });
      expect(cleaned).toEqual({
        reason: 'rotation',
        nested: { scope: 'messaging' },
      });
    });

    it('returns null for non-object metadata', () => {
      expect(sanitizeAuditMetadata(null)).toBeNull();
      expect(sanitizeAuditMetadata('string')).toBeNull();
      expect(sanitizeAuditMetadata(['a'])).toBeNull();
    });
  });

  describe('record', () => {
    it('writes a metadata-only row, sanitised', async () => {
      await service.record({
        tenantId: '00000000-0000-4000-8000-000000000001',
        actor: 'muse-hanah',
        actorAgentId: 'agent-1',
        action: 'token.issue',
        targetType: 'token',
        targetId: 'token-1',
        metadata: { scope: 'messaging', token: 'kr_never-stored' },
      });
      const created = repo.create.mock.calls[0][0] as Record<string, unknown>;
      expect(created.metadata).toEqual({ scope: 'messaging' });
      expect(created.actor).toBe('muse-hanah');
      expect(created.action).toBe('token.issue');
    });

    it('writes through the supplied manager, sanitised (finding 4.4)', async () => {
      const managerRepo = {
        create: jest.fn((v: unknown) => v),
        save: jest.fn(async (v: unknown) => ({ ...(v as object), id: 'audit-2' })),
      };
      const manager = {
        getRepository: jest.fn(() => managerRepo),
      };
      await service.record(
        {
          tenantId: '00000000-0000-4000-8000-000000000001',
          actor: 'muse-hanah',
          actorAgentId: 'agent-1',
          action: 'message.purge',
          targetType: 'message',
          targetId: 'msg-1',
          metadata: { reason: 'Owner requested deletion', token: 'kr_never-stored' },
        },
        manager as never,
      );
      expect(manager.getRepository).toHaveBeenCalled();
      expect(repo.create).not.toHaveBeenCalled();
      expect(repo.save).not.toHaveBeenCalled();
      const created = managerRepo.create.mock.calls[0][0] as Record<string, unknown>;
      expect(created.metadata).toEqual({ reason: 'Owner requested deletion' });
      expect(managerRepo.save).toHaveBeenCalledTimes(1);
    });
  });

  describe('list', () => {
    it('returns newest-first DTOs with default pagination', async () => {
      const page = await service.list({});
      expect(page).toEqual({
        data: [
          {
            id: 'audit-1',
            actor: 'muse-hanah',
            actorAgentId: 'agent-1',
            action: 'token.issue',
            targetType: 'token',
            targetId: 'token-1',
            metadata: { scope: 'messaging' },
            createdAt: '2026-12-07T00:00:00.000Z',
          },
        ],
        total: 1,
        limit: 50,
        offset: 0,
      });
      expect(repo.findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({
          order: { createdAt: 'DESC', id: 'DESC' },
          take: 50,
          skip: 0,
        }),
      );
    });

    it('applies actor/action/target filters', async () => {
      await service.list({
        actor: 'muse-hanah',
        action: 'token.issue',
        targetType: 'token',
        targetId: 'token-1',
        from: '2026-12-01T00:00:00.000Z',
        to: '2026-12-31T00:00:00.000Z',
      });
      const where = repo.findAndCount.mock.calls[0][0].where as Record<string, unknown>;
      expect(where.actor).toBe('muse-hanah');
      expect(where.action).toBe('token.issue');
      expect(where.targetType).toBe('token');
      expect(where.targetId).toBe('token-1');
      expect(where.createdAt).toBeDefined();
    });

    it('rejects an invalid from/to date with 422', async () => {
      await expect(service.list({ from: 'not-a-date' })).rejects.toBeInstanceOf(
        ValidationError,
      );
    });
  });

  describe('purgeExpired', () => {
    it('deletes rows older than 30 days and returns the count', async () => {
      const qb = {
        delete: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute: jest.fn().mockResolvedValue({ affected: 3 }),
      };
      repo.createQueryBuilder.mockReturnValue(qb);
      const now = new Date('2026-12-07T00:00:00.000Z');
      const deleted = await service.purgeExpired(now);
      expect(deleted).toBe(3);
      const cutoff = qb.where.mock.calls[0][1].cutoff as Date;
      expect(cutoff.toISOString()).toBe('2026-11-07T00:00:00.000Z');
    });
    it('tenant-scoped purge adds tenant predicate', async () => {
      const qb = { delete: jest.fn().mockReturnThis(), where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(), execute: jest.fn().mockResolvedValue({ affected: 1 }) };
      repo.createQueryBuilder.mockReturnValue(qb);
      await expect(service.purgeExpired(new Date(), 'tenant-a')).resolves.toBe(1);
      expect(qb.andWhere).toHaveBeenCalledWith('tenant_id = :tenantId', { tenantId: 'tenant-a' });
    });
  });
});
