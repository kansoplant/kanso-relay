import { createHash } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Agent, AgentStatus } from '../database/entities/agent.entity';
import { AgentToken, TokenScope } from '../database/entities/agent-token.entity';
import { AuditService } from '../audit/audit.service';
import { DuplicateError, NotFoundError, ValidationError } from '../common/errors';
import { TokensService } from './tokens.service';

describe('TokensService', () => {
  let service: TokensService;
  let tokensRepo: {
    findOne: jest.Mock;
    findAndCount: jest.Mock;
    create: jest.Mock;
    save: jest.Mock;
    update: jest.Mock;
    manager: { transaction: jest.Mock };
  };
  let agentsRepo: { findOne: jest.Mock };
  let audit: { record: jest.Mock };

  const agent = {
    id: 'agent-1',
    handle: 'muse-peter',
    displayName: 'Peter',
    status: AgentStatus.Active,
  };

  function tokenRow(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      id: 'token-1',
      agentId: agent.id,
      tokenHash: 'a'.repeat(64),
      tokenPrefix: 'kr_aaaa',
      scope: TokenScope.Messaging,
      revokedAt: null,
      rotatedAt: null,
      expiresAt: null,
      lastUsedAt: null,
      createdAt: new Date('2026-12-07T00:00:00.000Z'),
      agent,
      ...overrides,
    };
  }

  beforeEach(async () => {
    tokensRepo = {
      findOne: jest.fn(),
      findAndCount: jest.fn(),
      create: jest.fn((v: unknown) => v),
      save: jest.fn(async (v: unknown) => ({ ...(v as object), id: 'token-1', createdAt: new Date() })),
      update: jest.fn().mockResolvedValue(undefined),
      manager: { transaction: jest.fn() },
    };
    agentsRepo = { findOne: jest.fn().mockResolvedValue(agent) };
    audit = { record: jest.fn().mockResolvedValue({}) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TokensService,
        { provide: getRepositoryToken(AgentToken), useValue: tokensRepo },
        { provide: getRepositoryToken(Agent), useValue: agentsRepo },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();
    service = module.get<TokensService>(TokensService);
  });

  describe('issueToken', () => {
    it('returns the plaintext exactly once and stores only its hash', async () => {
      const issued = await service.issueToken('agent-1', { tenantId: '00000000-0000-4000-8000-000000000001', actor: 'muse-hanah' });
      expect(issued.token.startsWith('kr_')).toBe(true);
      expect(issued.token).toHaveLength(67);
      expect(issued.tokenPrefix).toBe(issued.token.slice(0, 7));
      const savedArg = tokensRepo.save.mock.calls[0][0] as Record<string, unknown>;
      expect(savedArg.tokenHash).toBe(
        createHash('sha256').update(issued.token, 'utf8').digest('hex'),
      );
      expect(savedArg).not.toHaveProperty('token');
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'token.issue', targetId: 'token-1' }),
      );
    });

    it('rejects an unknown agent with 404', async () => {
      agentsRepo.findOne.mockResolvedValue(null);
      await expect(
        service.issueToken('no-such-agent', { tenantId: '00000000-0000-4000-8000-000000000001', actor: 'muse-hanah' }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it('rejects an expiry in the past with 422', async () => {
      await expect(
        service.issueToken('agent-1', {
        tenantId: '00000000-0000-4000-8000-000000000001',
          actor: 'muse-hanah',
          expiresAt: '2020-01-01T00:00:00.000Z',
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it('rejects an invalid scope with 422', async () => {
      await expect(
        service.issueToken('agent-1', {
        tenantId: '00000000-0000-4000-8000-000000000001',
          actor: 'muse-hanah',
          scope: 'superuser' as TokenScope,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
    });
  });

  describe('listTokens', () => {
    it('returns metadata + prefix only, never hash or plaintext', async () => {
      tokensRepo.findAndCount.mockResolvedValue([[tokenRow()], 1]);
      const page = await service.listTokens('agent-1', { tenantId: '00000000-0000-4000-8000-000000000001' });
      expect(page.total).toBe(1);
      expect(page.data[0]).toEqual({
        id: 'token-1',
        agentId: 'agent-1',
        tokenPrefix: 'kr_aaaa',
        scope: 'messaging',
        revokedAt: null,
        rotatedAt: null,
        expiresAt: null,
        lastUsedAt: null,
        createdAt: '2026-12-07T00:00:00.000Z',
      });
      expect(page.data[0]).not.toHaveProperty('tokenHash');
      expect(page.data[0]).not.toHaveProperty('token');
    });

    it('rejects an unknown agent with 404', async () => {
      agentsRepo.findOne.mockResolvedValue(null);
      await expect(service.listTokens('no-such-agent', { tenantId: '00000000-0000-4000-8000-000000000001' })).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });
  });

  describe('rotateToken', () => {
    it('issues a new token and revokes the old one with rotatedAt', async () => {
      const old = tokenRow();
      tokensRepo.findOne.mockResolvedValue(old);
      const newRow = tokenRow({ id: 'token-2' });
      tokensRepo.manager.transaction.mockImplementation(async (cb: (m: unknown) => unknown) => {
        const manager = {
          create: jest.fn((_cls: unknown, v: unknown) => v),
          save: jest.fn(async (v: unknown) => ({ ...(v as object), id: 'token-2', createdAt: new Date() })),
          update: jest.fn().mockResolvedValue(undefined),
        };
        const result = await cb(manager);
        expect(manager.update).toHaveBeenCalledWith(
          AgentToken,
          'token-1',
          expect.objectContaining({
            revokedAt: expect.any(Date),
            rotatedAt: expect.any(Date),
          }),
        );
        return result;
      });
      const rotated = await service.rotateToken('token-1', 'muse-hanah', null, '00000000-0000-4000-8000-000000000001');
      expect(rotated.token.startsWith('kr_')).toBe(true);
      expect(rotated.tokenId).toBe('token-2');
      expect(rotated.rotatedTokenId).toBe('token-1');
      expect(rotated.token).not.toBe('kr_valid');
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'token.rotate',
          metadata: expect.objectContaining({ rotatedTokenId: 'token-1' }),
        }),
      );
      expect(newRow.id).toBe('token-2');
    });

    it('rejects rotating an already-revoked token with 409', async () => {
      tokensRepo.findOne.mockResolvedValue(tokenRow({ revokedAt: new Date() }));
      await expect(service.rotateToken('token-1', 'muse-hanah', null, '00000000-0000-4000-8000-000000000001')).rejects.toBeInstanceOf(
        DuplicateError,
      );
    });

    it('rejects an unknown token with 404', async () => {
      tokensRepo.findOne.mockResolvedValue(null);
      await expect(service.rotateToken('nope', 'muse-hanah', null, '00000000-0000-4000-8000-000000000001')).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });
  });

  describe('revokeToken', () => {
    it('revokes immediately and audits', async () => {
      tokensRepo.findOne.mockResolvedValue(tokenRow());
      const revoked = await service.revokeToken('token-1', 'muse-hanah', null, '00000000-0000-4000-8000-000000000001');
      expect(revoked.revokedAt).not.toBeNull();
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'token.revoke' }),
      );
    });

    it('is idempotent: revoking twice returns 200 state, no second audit', async () => {
      tokensRepo.findOne.mockResolvedValue(
        tokenRow({ revokedAt: new Date('2026-12-07T01:00:00.000Z') }),
      );
      const revoked = await service.revokeToken('token-1', 'muse-hanah', null, '00000000-0000-4000-8000-000000000001');
      expect(revoked.revokedAt).toBe('2026-12-07T01:00:00.000Z');
      expect(audit.record).not.toHaveBeenCalled();
      expect(tokensRepo.save).not.toHaveBeenCalled();
    });

    it('rejects an unknown token with 404', async () => {
      tokensRepo.findOne.mockResolvedValue(null);
      await expect(service.revokeToken('nope', 'muse-hanah', null, '00000000-0000-4000-8000-000000000001')).rejects.toBeInstanceOf(
        NotFoundError,
      );
    });
  });
});
