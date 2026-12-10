/**
 * AdminGuard — authorises `/admin/*` endpoints (rest.md §2, §5.3–§5.9).
 *
 * Must run AFTER `BearerAuthGuard` (controllers apply both guards, in
 * that order): it reads the already-verified `request.user` and requires
 * `scope = admin`. A messaging-scope token on an admin endpoint is a
 * 403 FORBIDDEN; a request with no authenticated user at all is a
 * 401 UNAUTHORIZED (guard used without authentication).
 */
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { TokenScope } from '../database/entities/agent-token.entity';
import { ForbiddenError, UnauthorizedError } from '../common/errors';
import type { RequestWithAgent } from './authenticated-agent';

@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<RequestWithAgent>();
    const user = request.user;
    if (!user) {
      throw new UnauthorizedError('Authentication required');
    }
    if (user.scope !== TokenScope.Admin) {
      throw new ForbiddenError('Admin scope required');
    }
    return true;
  }
}
