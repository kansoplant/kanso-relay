/**
 * PreAuthRateLimitMiddleware — thin Nest wrapper around
 * `PreAuthRateLimiter` (CODE-REVIEW-REMEDIATION-2026-12-08 finding
 * 4.7d). Registered in AppModule: Nest middleware runs before
 * guards, so a tripped limit answers 429 before `BearerAuthGuard`
 * (and therefore `AuthService.verifyToken`, i.e. the database) ever
 * runs. The counting/refund logic lives in the service so the guard
 * and the MCP auth path can refund successful authentications.
 */
import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import {
  getClientIp,
  PreAuthRateLimiter,
} from './pre-auth-rate-limiter.service';

@Injectable()
export class PreAuthRateLimitMiddleware implements NestMiddleware {
  constructor(private readonly limiter: PreAuthRateLimiter) {}

  use(req: Request, res: Response, next: NextFunction): void {
    if (!this.limiter.allow(getClientIp(req))) {
      res.setHeader('Retry-After', String(this.limiter.windowSeconds));
      // Same error shape as the rest of the API (rest.md §3); this
      // middleware runs before the exception filter, so the body is
      // built by hand.
      res.status(429).json({
        error: {
          code: 'RATE_LIMITED',
          message: `Rate limit exceeded: ${this.limiter.requestsPerMinute} requests per minute per IP (unauthenticated traffic)`,
        },
      });
      return;
    }
    next();
  }
}
