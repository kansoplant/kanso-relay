import type { ExecutionContext } from '@nestjs/common';
import { ForbiddenError } from '../common/errors';
import { OwnerGuard, RejectViewerGuard, ViewerGuard } from './viewer.guard';

function context(user?: Record<string, unknown>): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
}

describe('viewer scope guards', () => {
  const viewer = { agentId: 'human', scope: 'viewer' };
  const admin = { agentId: 'owner', scope: 'admin' };

  it('allows only viewer credentials on content routes', () => {
    expect(new ViewerGuard().canActivate(context(viewer))).toBe(true);
    expect(() => new ViewerGuard().canActivate(context(admin))).toThrow(ForbiddenError);
  });

  it('keeps viewer credentials off existing agent routes', () => {
    expect(new RejectViewerGuard().canActivate(context(admin))).toBe(true);
    expect(() => new RejectViewerGuard().canActivate(context(viewer))).toThrow(ForbiddenError);
  });

  it('allows only the configured Owner admin identity to administer grants', () => {
    const prior = process.env.RELAY_OWNER_AGENT_ID;
    process.env.RELAY_OWNER_AGENT_ID = 'owner';
    try {
      expect(new OwnerGuard().canActivate(context(admin))).toBe(true);
      expect(() => new OwnerGuard().canActivate(context({ agentId: 'other', scope: 'admin' }))).toThrow(ForbiddenError);
      expect(() => new OwnerGuard().canActivate(context(viewer))).toThrow(ForbiddenError);
    } finally {
      if (prior === undefined) delete process.env.RELAY_OWNER_AGENT_ID;
      else process.env.RELAY_OWNER_AGENT_ID = prior;
    }
  });
});
