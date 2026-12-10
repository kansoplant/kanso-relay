/**
 * Pagination helpers for list endpoints (rest.md §4).
 *
 * - `limit`: default 50, max 100, min 1.
 * - `offset`: default 0, min 0.
 * - Response shape: `{ data, total, limit, offset }` (`PaginatedResponse`).
 *
 * Query values arrive as strings (or numbers when called from services);
 * anything non-numeric, non-integer or negative is a 422 VALIDATION_ERROR.
 */
import { ValidationError } from './errors';
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from '@kanso-relay/shared';

export interface Pagination {
  limit: number;
  offset: number;
}

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  limit: number;
  offset: number;
}

function parseNonNegativeInt(
  value: unknown,
  field: 'limit' | 'offset',
): number | undefined {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw new ValidationError(`Invalid ${field}: must be a non-negative integer`, {
      field,
    });
  }
  return n;
}

/** Normalise raw `limit`/`offset` query values into a clamped page. */
export function normalizePagination(query: {
  limit?: unknown;
  offset?: unknown;
}): Pagination {
  const rawLimit = parseNonNegativeInt(query.limit, 'limit');
  const rawOffset = parseNonNegativeInt(query.offset, 'offset');
  const limit = Math.min(rawLimit ?? DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT);
  return {
    // A limit of 0 is meaningless for a list; clamp it to 1.
    limit: Math.max(limit, 1),
    offset: rawOffset ?? 0,
  };
}

/** Wrap a page of items in the standard `PaginatedResponse` shape. */
export function paginate<T>(
  items: T[],
  total: number,
  { limit, offset }: Pagination,
): PaginatedResult<T> {
  return { data: items, total, limit, offset };
}
