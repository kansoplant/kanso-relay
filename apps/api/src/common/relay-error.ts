/**
 * Mapping from any thrown error to the standard Relay error shape
 * (rest.md §3): `{ error: { code, message, details? } }` + HTTP status.
 *
 * Single mapping point, shared by the REST exception filter and the MCP
 * tool layer (which reuses the Relay `code`, not the HTTP status):
 * - `RelayApiError` (Worker A/B services, guards) already carries its
 *   code/status — pass it through unchanged.
 * - Nest built-in `HttpException`s (thrown by Worker B's
 *   MessagingService/QueueService) are translated by status:
 *   400/422 -> VALIDATION_ERROR, 401 -> UNAUTHORIZED, 403 -> FORBIDDEN,
 *   404 -> NOT_FOUND, 409 -> DUPLICATE_REQUEST, 429 -> RATE_LIMITED.
 *   (400 is mapped to **422**, not 400: the contract has no 400 error
 *   code — every client-input failure is a 422 VALIDATION_ERROR. This
 *   includes `ValidationPipe` failures, which Nest raises as 400.)
 * - Anything else -> 500 INTERNAL_ERROR with a generic message. No
 *   stack trace, token, or message content ever leaves the process in
 *   an error body.
 */
import { HttpException, HttpStatus } from '@nestjs/common';
import { RelayApiError } from './errors';

export interface RelayErrorBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface MappedRelayError {
  status: number;
  error: RelayErrorBody;
}

const MAPPING_BY_STATUS: Record<number, { status: number; code: string }> = {
  [HttpStatus.BAD_REQUEST]: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    code: 'VALIDATION_ERROR',
  },
  [HttpStatus.UNAUTHORIZED]: {
    status: HttpStatus.UNAUTHORIZED,
    code: 'UNAUTHORIZED',
  },
  [HttpStatus.FORBIDDEN]: { status: HttpStatus.FORBIDDEN, code: 'FORBIDDEN' },
  [HttpStatus.NOT_FOUND]: { status: HttpStatus.NOT_FOUND, code: 'NOT_FOUND' },
  [HttpStatus.CONFLICT]: {
    status: HttpStatus.CONFLICT,
    code: 'DUPLICATE_REQUEST',
  },
  [HttpStatus.UNPROCESSABLE_ENTITY]: {
    status: HttpStatus.UNPROCESSABLE_ENTITY,
    code: 'VALIDATION_ERROR',
  },
  [HttpStatus.TOO_MANY_REQUESTS]: {
    status: HttpStatus.TOO_MANY_REQUESTS,
    code: 'RATE_LIMITED',
  },
};

/** Extract a safe, human-readable message from a Nest exception body. */
function messageFromResponse(response: unknown, fallback: string): string {
  if (typeof response === 'string') {
    return response;
  }
  if (response !== null && typeof response === 'object') {
    const message = (response as { message?: unknown }).message;
    if (typeof message === 'string' && message.length > 0) {
      return message;
    }
    if (Array.isArray(message)) {
      const parts = message.filter(
        (part): part is string =>
          typeof part === 'string' && part.length > 0,
      );
      if (parts.length > 0) {
        return parts.join('; ');
      }
    }
    const nested = (response as { error?: { message?: unknown } }).error;
    if (typeof nested?.message === 'string' && nested.message.length > 0) {
      return nested.message;
    }
  }
  return fallback;
}

export function toRelayError(err: unknown): MappedRelayError {
  if (err instanceof RelayApiError) {
    const body = err.getResponse() as { error: RelayErrorBody };
    return { status: err.getStatus(), error: body.error };
  }
  if (err instanceof HttpException) {
    const status = err.getStatus();
    const mapped = MAPPING_BY_STATUS[status] ?? {
      status: status >= 500 ? status : HttpStatus.UNPROCESSABLE_ENTITY,
      code: status >= 500 ? 'INTERNAL_ERROR' : 'VALIDATION_ERROR',
    };
    // 5xx: never leak internal detail, even when Nest has a message.
    const message =
      mapped.status >= 500
        ? 'Internal server error'
        : messageFromResponse(err.getResponse(), err.message);
    return { status: mapped.status, error: { code: mapped.code, message } };
  }

  // Body-parser errors (e.g. `PayloadTooLargeError`, status 413) are
  // plain `Error`s, not `HttpException`s — Nest does not convert them.
  // Treat any error carrying a numeric HTTP `status`/`statusCode` the
  // same way as an `HttpException` with that status.
  const plainStatus = plainErrorStatus(err);
  if (plainStatus !== undefined) {
    const mapped = MAPPING_BY_STATUS[plainStatus] ?? {
      status:
        plainStatus >= 500
          ? plainStatus
          : HttpStatus.UNPROCESSABLE_ENTITY,
      code: plainStatus >= 500 ? 'INTERNAL_ERROR' : 'VALIDATION_ERROR',
    };
    const message =
      mapped.status >= 500
        ? 'Internal server error'
        : err instanceof Error
          ? err.message
          : 'Validation error';
    return { status: mapped.status, error: { code: mapped.code, message } };
  }
  return {
    status: HttpStatus.INTERNAL_SERVER_ERROR,
    error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
  };
}

/** Numeric HTTP status carried by a plain (non-`HttpException`) error. */
function plainErrorStatus(err: unknown): number | undefined {
  if (err === null || typeof err !== 'object') {
    return undefined;
  }
  const record = err as { status?: unknown; statusCode?: unknown };
  const status = record.status ?? record.statusCode;
  return typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status < 600
    ? status
    : undefined;
}
