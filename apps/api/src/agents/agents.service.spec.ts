import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Agent, AgentStatus } from '../database/entities/agent.entity';
import { AuditService } from '../audit/audit.service';
import { DuplicateError, NotFoundError, ValidationError } from '../common/errors';
import { AgentsService } from './agents.service';

describe('AgentsService', () => {
  let service: AgentsService;
  let agentsRepo: {
    findOne: jest.Mock;
    findAndCount: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
  };
  let audit: { record: jest.Mock };

  const now = new Date('2026-12-07T00:00:00.000Z');

  function agentRow(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      id: 'agent-1',
      handle: 'muse-peter',
      displayName: 'Peter',
      title: null,
      status: AgentStatus.Active,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
  }

  beforeEach(async () => {
    agentsRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      findAndCount: jest.fn(),
      create: jest.fn((v: unknown) => v),
      save: jest.fn(async (v: unknown) => ({
        ...(v as object),
        id: 'agent-1',
        createdAt: now,
        updatedAt: now,
      })),
    };
    audit = { record: jest.fn().mockResolvedValue({}) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AgentsService,
        { provide: getRepositoryToken(Agent), useValue: agentsRepo },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();
    service = module.get<AgentsService>(AgentsService);
  });

  describe('createAgent', () => {
    it('creates an active agent and audits agent.create', async () => {
      const dto = await service.createAgent({
        tenantId: '00000000-0000-4000-8000-000000000001',
        handle: 'muse-peter',
        displayName: 'Peter',
        actor: 'muse-hanah',
      });
      expect(dto).toEqual({
        id: 'agent-1',
        handle: 'muse-peter',
        displayName: 'Peter',
        title: null,
        status: 'active',
        createdAt: '2026-12-07T00:00:00.000Z',
        updatedAt: '2026-12-07T00:00:00.000Z',
      });
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'agent.create', targetId: 'agent-1' }),
      );
    });

    it('stores the job title separately, trimmed; blank is null', async () => {
      const dto = await service.createAgent({
        tenantId: '00000000-0000-4000-8000-000000000001',
        handle: 'muse-peter',
        displayName: 'Peter',
        title: '  Content Marketing Specialist  ',
        actor: 'muse-hanah',
      });
      expect(dto.displayName).toBe('Peter');
      expect(dto.title).toBe('Content Marketing Specialist');
      const blank = await service.createAgent({
        tenantId: '00000000-0000-4000-8000-000000000001',
        handle: 'muse-ethan',
        title: '   ',
        actor: 'muse-hanah',
      });
      expect(blank.title).toBeNull();
    });

    it('rejects a title over 128 characters with 422', async () => {
      await expect(service.createAgent({
        tenantId: '00000000-0000-4000-8000-000000000001',
        handle: 'muse-peter', title: 'x'.repeat(129),
        actor: 'muse-hanah',
      })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });

    it('rejects a duplicate handle with 409 DUPLICATE_REQUEST', async () => {
      agentsRepo.findOne.mockResolvedValue(agentRow());
      await expect(
        service.createAgent({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-peter', actor: 'muse-hanah' }),
      ).rejects.toBeInstanceOf(DuplicateError);
      await expect(
        service.createAgent({ tenantId: '00000000-0000-4000-8000-000000000001', handle: 'muse-peter', actor: 'muse-hanah' }),
      ).rejects.toMatchObject({ code: 'DUPLICATE_REQUEST', status: 409 });
    });

    it('rejects invalid handles with 422', async () => {
      for (const bad of ['Muse-Peter', 'muse peter', 'muse.peter', '', 'a'.repeat(65)]) {
        await expect(
          service.createAgent({ tenantId: '00000000-0000-4000-8000-000000000001', handle: bad, actor: 'muse-hanah' }),
        ).rejects.toBeInstanceOf(ValidationError);
      }
    });

    it('accepts handles with digits, dash and underscore', async () => {
      const dto = await service.createAgent({
        tenantId: '00000000-0000-4000-8000-000000000001',
        handle: 'muse-peter_2',
        actor: 'muse-hanah',
      });
      expect(dto.handle).toBe('muse-peter_2');
    });
  });

  describe('listAgents', () => {
    it('applies the default page (limit 50, offset 0)', async () => {
      agentsRepo.findAndCount.mockResolvedValue([[agentRow()], 1]);
      const page = await service.listAgents({});
      expect(page).toEqual({
        data: [
          {
            id: 'agent-1',
            handle: 'muse-peter',
            displayName: 'Peter',
            title: null,
            status: 'active',
            createdAt: '2026-12-07T00:00:00.000Z',
            updatedAt: '2026-12-07T00:00:00.000Z',
          },
        ],
        total: 1,
        limit: 50,
        offset: 0,
      });
      expect(agentsRepo.findAndCount).toHaveBeenCalledWith(
        expect.objectContaining({ take: 50, skip: 0 }),
      );
    });

    it('rejects an invalid status filter with 422', async () => {
      await expect(service.listAgents({ status: 'deleted' })).rejects.toBeInstanceOf(
        ValidationError,
      );
    });
  });

  describe('getAgent / updateAgent', () => {
    it('returns 404 for an unknown agent', async () => {
      await expect(service.getAgent('nope', '00000000-0000-4000-8000-000000000001')).rejects.toBeInstanceOf(NotFoundError);
      await expect(
        service.updateAgent('nope', { tenantId: '00000000-0000-4000-8000-000000000001', status: AgentStatus.Suspended, actor: 'muse-hanah' }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it('suspending writes agent.suspend (not agent.update)', async () => {
      agentsRepo.findOne.mockResolvedValue(agentRow());
      const dto = await service.updateAgent('agent-1', {
        tenantId: '00000000-0000-4000-8000-000000000001',
        status: AgentStatus.Suspended,
        actor: 'muse-hanah',
      });
      expect(dto.status).toBe('suspended');
      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'agent.suspend' }),
      );
    });

    it('updating displayName writes agent.update', async () => {
      agentsRepo.findOne.mockResolvedValue(agentRow());
      await service.updateAgent('agent-1', {
        tenantId: '00000000-0000-4000-8000-000000000001',
        displayName: 'Peter — Content',
        actor: 'muse-hanah',
      });
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'agent.update' }),
      );
    });

    it('updating and clearing title writes agent.update', async () => {
      const row = agentRow();
      agentsRepo.findOne.mockResolvedValue(row);
      const dto = await service.updateAgent('agent-1', {
        tenantId: '00000000-0000-4000-8000-000000000001',
        title: ' Content ',
        actor: 'muse-hanah',
      });
      expect(dto.title).toBe('Content');
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'agent.update' }),
      );
      audit.record.mockClear();
      const cleared = await service.updateAgent('agent-1', {
        tenantId: '00000000-0000-4000-8000-000000000001',
        title: null,
        actor: 'muse-hanah',
      });
      expect(cleared.title).toBeNull();
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'agent.update' }),
      );
    });

    it('rejects an invalid status with 422', async () => {
      agentsRepo.findOne.mockResolvedValue(agentRow());
      await expect(
        service.updateAgent('agent-1', {
        tenantId: '00000000-0000-4000-8000-000000000001',
          status: 'deleted' as AgentStatus,
          actor: 'muse-hanah',
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    });
  });
});
