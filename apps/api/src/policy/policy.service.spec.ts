import { QueryFailedError } from 'typeorm';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Agent, AgentStatus } from '../database/entities/agent.entity';
import { AllowlistEntry } from '../database/entities/allowlist-entry.entity';
import { AuditService } from '../audit/audit.service';
import { DuplicateError, NotFoundError, ValidationError } from '../common/errors';
import { PolicyService } from './policy.service';

describe('PolicyService', () => {
  let service: PolicyService;
  let allowlistRepo: {
    find: jest.Mock;
    findOne: jest.Mock;
    findAndCount: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    remove: jest.Mock;
  };
  let agentsRepo: { findOne: jest.Mock; find: jest.Mock };
  let audit: { record: jest.Mock };

  const hanah = {
    id: 'agent-hanah',
    handle: 'muse-hanah',
    displayName: 'Hanah',
    status: AgentStatus.Active,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const peter = {
    id: 'agent-peter',
    handle: 'muse-peter',
    displayName: 'Peter',
    status: AgentStatus.Active,
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  const ethan = {
    id: 'agent-ethan',
    handle: 'muse-ethan',
    displayName: 'Ethan',
    status: AgentStatus.Active,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const agentsById: Record<string, typeof hanah> = {
    'agent-hanah': hanah,
    'agent-peter': peter,
    'agent-ethan': ethan,
  };

  beforeEach(async () => {
    allowlistRepo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      findAndCount: jest.fn(),
      create: jest.fn((v: unknown) => v),
      save: jest.fn(async (v: unknown) => ({
        ...(v as object),
        id: 'allow-1',
        createdAt: new Date('2026-12-07T00:00:00.000Z'),
      })),
      remove: jest.fn().mockResolvedValue(undefined),
    };
    agentsRepo = {
      findOne: jest.fn(async ({ where }: { where: { id: string } }) => agentsById[where.id] ?? null),
      find: jest.fn().mockResolvedValue([ethan, hanah, peter]),
    };
    audit = { record: jest.fn().mockResolvedValue({}) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PolicyService,
        { provide: getRepositoryToken(AllowlistEntry), useValue: allowlistRepo },
        { provide: getRepositoryToken(Agent), useValue: agentsRepo },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();
    service = module.get<PolicyService>(PolicyService);
  });

  describe('canMessage', () => {
    it('allows any active agent when the sender has no allowlist rows (bootstrap default)', async () => {
      allowlistRepo.find.mockResolvedValue([]);
      expect(await service.canMessage('agent-hanah', 'agent-peter')).toBe(true);
      expect(await service.canMessage('agent-hanah', 'agent-ethan')).toBe(true);
    });

    it('restricts to listed recipients once the sender has allowlist rows', async () => {
      allowlistRepo.find.mockResolvedValue([
        { senderAgentId: 'agent-hanah', recipientAgentId: 'agent-peter' },
      ]);
      expect(await service.canMessage('agent-hanah', 'agent-peter')).toBe(true);
      expect(await service.canMessage('agent-hanah', 'agent-ethan')).toBe(false);
    });

    it('denies a suspended recipient even with no allowlist rows', async () => {
      allowlistRepo.find.mockResolvedValue([]);
      agentsRepo.findOne.mockResolvedValueOnce({
        ...peter,
        status: AgentStatus.Suspended,
      });
      expect(await service.canMessage('agent-hanah', 'agent-peter')).toBe(false);
    });

    it('denies an unknown recipient', async () => {
      agentsRepo.findOne.mockResolvedValue(null);
      expect(await service.canMessage('agent-hanah', 'agent-ghost')).toBe(false);
    });

    it('denies messaging oneself', async () => {
      expect(await service.canMessage('agent-hanah', 'agent-hanah')).toBe(false);
    });
  });

  describe('listAllowedRecipients', () => {
    it('returns all other active agents when no allowlist rows exist', async () => {
      allowlistRepo.find.mockResolvedValue([]);
      const page = await service.listAllowedRecipients('agent-hanah', {});
      expect(page.total).toBe(2);
      expect(page.data.map((a) => a.handle)).toEqual(['muse-ethan', 'muse-peter']);
    });

    it('returns only listed active recipients when rows exist', async () => {
      allowlistRepo.find.mockResolvedValue([
        { senderAgentId: 'agent-hanah', recipientAgentId: 'agent-peter' },
      ]);
      const page = await service.listAllowedRecipients('agent-hanah', {});
      expect(page.total).toBe(1);
      expect(page.data[0].handle).toBe('muse-peter');
    });
  });

  describe('addAllowlistEntry', () => {
    it('adds an entry and audits allowlist.add', async () => {
      const dto = await service.addAllowlistEntry('agent-hanah', 'agent-peter', 'muse-hanah', 'agent-hanah', '00000000-0000-4000-8000-000000000001');
      expect(dto.senderHandle).toBe('muse-hanah');
      expect(dto.recipientHandle).toBe('muse-peter');
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'allowlist.add' }),
      );
    });

    it('rejects a duplicate entry with 409', async () => {
      allowlistRepo.save.mockRejectedValue(
        new QueryFailedError('insert', [], { code: '23505' } as never),
      );
      await expect(
        service.addAllowlistEntry('agent-hanah', 'agent-peter', 'muse-hanah', null, '00000000-0000-4000-8000-000000000001'),
      ).rejects.toBeInstanceOf(DuplicateError);
    });

    it('rejects self-allowlisting with 422', async () => {
      await expect(
        service.addAllowlistEntry('agent-hanah', 'agent-hanah', 'muse-hanah', null, '00000000-0000-4000-8000-000000000001'),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it('rejects an unknown agent with 404', async () => {
      await expect(
        service.addAllowlistEntry('agent-hanah', 'agent-ghost', 'muse-hanah', null, '00000000-0000-4000-8000-000000000001'),
      ).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('removeAllowlistEntry', () => {
    it('removes an existing entry and audits allowlist.remove', async () => {
      allowlistRepo.findOne.mockResolvedValue({
        id: 'allow-1',
        senderAgentId: 'agent-hanah',
        recipientAgentId: 'agent-peter',
      });
      const result = await service.removeAllowlistEntry('agent-hanah', 'agent-peter', 'muse-hanah', null, '00000000-0000-4000-8000-000000000001');
      expect(result).toEqual({ removed: true });
      expect(allowlistRepo.remove).toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'allowlist.remove' }),
      );
    });

    it('is idempotent: removing a missing entry returns removed:false, no audit', async () => {
      const result = await service.removeAllowlistEntry('agent-hanah', 'agent-ethan', 'muse-hanah', null, '00000000-0000-4000-8000-000000000001');
      expect(result).toEqual({ removed: false });
      expect(audit.record).not.toHaveBeenCalled();
    });
  });
});
