/**
 * SecurityHeadersMiddleware — hardening headers for every API response
 * (CODE-REVIEW-REMEDIATION-2026-12-08 finding 4.7b).
 *
 * Hand-rolled (~10 lines) instead of the `helmet` package: `pnpm add`
 * fails in this environment with an EPERM chown error on the overlay
 * filesystem (see the M5 follow-up), and the four headers below are
 * all this JSON-only API needs.
 *
 * No Content-Security-Policy here: the API serves JSON only, so CSP
 * belongs on the nginx edge (apps/web/nginx.trial.conf), which covers
 * both the static dashboard and the proxied API responses.
 *
 * Registered in AppModule (not only in main.ts) so the headers are
 * present in every app built from the module, including the e2e
 * suites. `x-powered-by` is additionally disabled in main.ts; the
 * `removeHeader` here covers apps that never run main.ts (Express
 * sets that header in its init middleware, so removing it in a later
 * middleware is effective).
 */
import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

@Injectable()
export class SecurityHeadersMiddleware implements NestMiddleware {
  use(_req: Request, res: Response, next: NextFunction): void {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.removeHeader('X-Powered-By');
    next();
  }
}
