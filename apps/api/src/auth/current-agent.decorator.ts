/**
 * `@CurrentAgent()` — parameter decorator that injects the authenticated
 * agent (`request.user`, set by `BearerAuthGuard`) into a controller
 * handler. Worker C wires it into the REST/MCP controllers.
 */
import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import type { AuthenticatedAgent, RequestWithAgent } from './authenticated-agent';

export const CurrentAgent = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedAgent | undefined => {
    return ctx.switchToHttp().getRequest<RequestWithAgent>().user;
  },
);
