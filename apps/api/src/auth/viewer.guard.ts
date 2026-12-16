import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ForbiddenError, UnauthorizedError } from '../common/errors';
import type { RequestWithAgent } from './authenticated-agent';

/** Restricts M8 content endpoints to the separate viewer credential. */
@Injectable()
export class ViewerGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest<RequestWithAgent>().user;
    if (!user) throw new UnauthorizedError('Authentication required');
    if (user.scope !== 'viewer') throw new ForbiddenError('Viewer scope required');
    return true;
  }
}

/** Keeps viewer tokens out of agent mailbox, mutation, asset and queue routes. */
@Injectable()
export class RejectViewerGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest<RequestWithAgent>().user;
    if (!user) throw new UnauthorizedError('Authentication required');
    if (user.scope === 'viewer') {
      throw new ForbiddenError('Viewer tokens cannot use agent endpoints');
    }
    return true;
  }
}

/** Owner-only control for issuing/revoking human viewer credentials and grants. */
@Injectable()
export class OwnerGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest<RequestWithAgent>().user;
    if (!user) throw new UnauthorizedError('Authentication required');
    if (user.scope !== 'admin' || !process.env.RELAY_OWNER_AGENT_ID ||
        user.agentId !== process.env.RELAY_OWNER_AGENT_ID) {
      throw new ForbiddenError('Owner authorization required');
    }
    return true;
  }
}
