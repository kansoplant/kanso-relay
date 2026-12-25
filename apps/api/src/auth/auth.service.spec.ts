import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { AgentStatus } from '../database/entities/agent.entity';
import { AgentToken, TokenScope } from '../database/entities/agent-token.entity';
import { ViewerToken } from '../database/entities/viewer-token.entity';
import { AuditService } from '../audit/audit.service';
import { UnauthorizedError } from '../common/errors';
import { AuthService } from './auth.service';
import { generateAgentToken, hashAgentToken } from './token.util';

describe('AuthService', () => {
  let service: AuthService;
  let tokensRepo: {
    findOne: jest.Mock;
    update: jest.Mock;
  };
  let viewerTokensRepo: { findOne: jest.Mock; update: jest.Mock };
  let audit: { record: jest.Mock };

  const agent = {
    id: 'agent-1',
    tenantId: '00000000-0000-4000-8000-000000000001',
    handle: 'muse-hanah',
    displayName: 'Hanah',
    title: 'Chief Agent',
    status: AgentStatus.Active,
  };

  function tokenRow(overrides: Partial<Record<string, unknown>> = {}) {
    return {
      id: 'token-1',
      agentId: agent.id,
      tokenHash: hashAgentToken('kr_valid'),
      tokenPrefix: 'kr_vali',
      scope: TokenScope.Messaging,
      revokedAt: null,
      rotatedAt: null,
      expiresAt: null,
      lastUsedAt: null,
      createdAt: new Date(),
      agent,
      ...overrides,
    };
  }

  beforeEach(async () => {
    tokensRepo = { findOne: jest.fn(), update: jest.fn().mockResolvedValue(undefined) };
    viewerTokensRepo = { findOne: jest.fn().mockResolvedValue(null), update: jest.fn().mockResolvedValue(undefined) };
    audit = { record: jest.fn().mockResolvedValue({}) };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        { provide: getRepositoryToken(AgentToken), useValue: tokensRepo },
        { provide: getRepositoryToken(ViewerToken), useValue: viewerTokensRepo },
        { provide: AuditService, useValue: audit },
      ],
    }).compile();
    service = module.get<AuthService>(AuthService);
  });

  it('verifies a valid token and updates lastUsedAt', async () => {
    tokensRepo.findOne.mockResolvedValue(tokenRow());
    const result = await service.verifyToken('kr_valid');
    expect(result).toEqual({
      agentId: 'agent-1',
      handle: 'muse-hanah',
      displayName: 'Hanah',
      title: 'Chief Agent',
      scope: TokenScope.Messaging,
      status: AgentStatus.Active,
      tokenId: 'token-1', tenantId: '00000000-0000-4000-8000-000000000001',
    });
    expect(tokensRepo.update).toHaveBeenCalledWith(
      'token-1',
      expect.objectContaining({ lastUsedAt: expect.any(Date) }),
    );
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('does not rewrite lastUsedAt when the token was used within 5 minutes', async () => {
    // CODE-REVIEW-REMEDIATION-2026-12-08 finding 4.7(e): the
    // unconditional UPDATE on every request is a write per request;
    // only refresh lastUsedAt when it is null or older than 5 minutes.
    tokensRepo.findOne.mockResolvedValue(
      tokenRow({ lastUsedAt: new Date() }),
    );
    await service.verifyToken('kr_valid');
    await service.verifyToken('kr_valid');
    expect(tokensRepo.update).not.toHaveBeenCalled();
  });

  it('rewrites lastUsedAt when the previous use is older than 5 minutes', async () => {
    tokensRepo.findOne.mockResolvedValue(
      tokenRow({ lastUsedAt: new Date(Date.now() - 6 * 60 * 1000) }),
    );
    await service.verifyToken('kr_valid');
    expect(tokensRepo.update).toHaveBeenCalledTimes(1);
    expect(tokensRepo.update).toHaveBeenCalledWith(
      'token-1',
      expect.objectContaining({ lastUsedAt: expect.any(Date) }),
    );
  });

  it('rejects an unknown token with 401 UNAUTHORIZED', async () => {
    tokensRepo.findOne.mockResolvedValue(null);
    await expect(service.verifyToken('kr_nope')).rejects.toBeInstanceOf(UnauthorizedError);
    await expect(service.verifyToken('kr_nope')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      status: 401,
    });
    expect(tokensRepo.update).not.toHaveBeenCalled();
  });

  it('rejects a revoked token with 403 FORBIDDEN and audits auth.failed', async () => {
    tokensRepo.findOne.mockResolvedValue(tokenRow({ revokedAt: new Date() }));
    await expect(service.verifyToken('kr_valid')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'auth.failed', metadata: { reason: 'revoked' } }),
    );
  });

  it('rejects an expired token with 401 UNAUTHORIZED and audits auth.failed', async () => {
    tokensRepo.findOne.mockResolvedValue(
      tokenRow({ expiresAt: new Date(Date.now() - 1000) }),
    );
    await expect(service.verifyToken('kr_valid')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      status: 401,
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { reason: 'expired' } }),
    );
  });

  it('rejects a token of a suspended agent with 403 FORBIDDEN', async () => {
    tokensRepo.findOne.mockResolvedValue(
      tokenRow({ agent: { ...agent, status: AgentStatus.Suspended } }),
    );
    await expect(service.verifyToken('kr_valid')).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });
    expect(audit.record).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { reason: 'agent_suspended' } }),
    );
    expect(tokensRepo.update).not.toHaveBeenCalled();
  });

  it('accepts an admin-scope token and returns its scope', async () => {
    tokensRepo.findOne.mockResolvedValue(tokenRow({ scope: TokenScope.Admin }));
    const result = await service.verifyToken('kr_valid');
    expect(result.scope).toBe(TokenScope.Admin);
  });

  it('verifies a separate viewer token and refreshes its last-used time', async () => {
    tokensRepo.findOne.mockResolvedValue(null);
    viewerTokensRepo.findOne.mockResolvedValue({
      id: 'viewer-token-1', tenantId: agent.tenantId, agentId: agent.id, tokenHash: hashAgentToken('kv_valid'),
      tokenPrefix: 'kv_valid', revokedAt: null, expiresAt: null, lastUsedAt: null,
      agent,
    });
    const result = await service.verifyToken('kv_valid');
    expect(result).toEqual({
      agentId: agent.id, handle: agent.handle, displayName: agent.displayName, title: agent.title,
      scope: 'viewer', status: AgentStatus.Active, tokenId: 'viewer-token-1', tenantId: '00000000-0000-4000-8000-000000000001',
    });
    expect(viewerTokensRepo.update).toHaveBeenCalledWith(
      'viewer-token-1', expect.objectContaining({ lastUsedAt: expect.any(Date) }),
    );
  });

  it('never compares the plaintext token itself (only its hash)', async () => {
    const plaintext = generateAgentToken();
    tokensRepo.findOne.mockResolvedValue(tokenRow({ tokenHash: hashAgentToken(plaintext) }));
    await service.verifyToken(plaintext);
    expect(tokensRepo.findOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tokenHash: hashAgentToken(plaintext) },
      }),
    );
    const whereArg = tokensRepo.findOne.mock.calls[0][0].where as { tokenHash: string };
    expect(whereArg.tokenHash).not.toContain(plaintext);
    expect(whereArg.tokenHash).toHaveLength(64);
  });
});
