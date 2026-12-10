/**
 * Error classes for the KANSO Relay API — shape follows the standard error
 * contract in `docs/api/rest.md` §3:
 *
 *   { "error": { "code": "VALIDATION_ERROR", "message": "...", "details": {...} } }
 *
 * Every error carries its Relay error code and HTTP status, and never a
 * stack trace, token, or message content. These classes extend
 * `HttpException` with the contract-shaped response body already built,
 * so the shape holds even before Worker C adds the global exception
 * filter; the filter (when it lands) only needs to pass the body through.
 *
 * Error-code / HTTP mapping (rest.md §3):
 * - UNAUTHORIZED  401 — missing/invalid/expired token
 * - FORBIDDEN     403 — valid token without the right (revoked token,
 *   suspended agent, messaging token on an admin endpoint, allowlist)
 * - NOT_FOUND     404 — resource not found (or owned by another agent)
 * - VALIDATION_ERROR 422 — invalid body/query
 * - DUPLICATE_REQUEST 409 — conflict outside idempotency (duplicate handle)
 * - RATE_LIMITED  429 — rate limit exceeded
 * - INTERNAL_ERROR 500 — server error (no internal detail leaked)
 */
import { HttpException, HttpStatus } from '@nestjs/common';

/** Base class: a Relay API error with a stable machine-readable code. */
export class RelayApiError extends HttpException {
  readonly code: string;

  constructor(
    code: string,
    status: HttpStatus,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(
      {
        error: {
          code,
          message,
          ...(details !== undefined ? { details } : {}),
        },
      },
      status,
    );
    this.code = code;
  }
}

/** 401 — missing, malformed, invalid, or expired token. */
export class UnauthorizedError extends RelayApiError {
  constructor(
    message = 'Authentication required',
    details?: Record<string, unknown>,
  ) {
    super('UNAUTHORIZED', HttpStatus.UNAUTHORIZED, message, details);
  }
}

/** 403 — authenticated but not allowed (revoked token, suspended agent, wrong scope, allowlist). */
export class ForbiddenError extends RelayApiError {
  constructor(message = 'Forbidden', details?: Record<string, unknown>) {
    super('FORBIDDEN', HttpStatus.FORBIDDEN, message, details);
  }
}

/** 404 — resource not found (or owned by another agent — existence is not leaked). */
export class NotFoundError extends RelayApiError {
  constructor(message = 'Not found', details?: Record<string, unknown>) {
    super('NOT_FOUND', HttpStatus.NOT_FOUND, message, details);
  }
}

/** 422 — request body/query invalid. */
export class ValidationError extends RelayApiError {
  constructor(
    message = 'Validation failed',
    details?: Record<string, unknown>,
  ) {
    super('VALIDATION_ERROR', HttpStatus.UNPROCESSABLE_ENTITY, message, details);
  }
}

/** 409 — conflict outside idempotency (e.g. duplicate agent handle). */
export class DuplicateError extends RelayApiError {
  constructor(message = 'Duplicate request', details?: Record<string, unknown>) {
    super('DUPLICATE_REQUEST', HttpStatus.CONFLICT, message, details);
  }
}

/** 429 — rate limit exceeded. */
export class RateLimitedError extends RelayApiError {
  constructor(
    message = 'Rate limit exceeded',
    details?: Record<string, unknown>,
  ) {
    super('RATE_LIMITED', HttpStatus.TOO_MANY_REQUESTS, message, details);
  }
}
