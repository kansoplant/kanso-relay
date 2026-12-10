/**
 * Small input validators shared by the REST controllers (and, for UUIDs,
 * the MCP tool layer). Controllers validate *shape* (is this a UUID? is
 * this a known enum value?) and let the services validate *semantics*
 * (does the thread exist? is the sender a member?).
 *
 * Every failure is a 422 VALIDATION_ERROR per the contract (rest.md §3);
 * a malformed id is a client-input failure, not a 404 — a 404 would
 * imply the id was well-formed but absent.
 */
import { ValidationError } from './errors';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** Throw 422 unless `value` is a UUID string. */
export function assertUuid(value: unknown, field: string): string {
  if (!isUuid(value)) {
    throw new ValidationError(`Invalid ${field}: must be a UUID`, { field });
  }
  return value;
}

/**
 * Throw 422 unless `value` is absent or one of `allowed`. Returns the
 * value (or `undefined` when absent) typed as the enum member.
 */
export function assertEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
): T | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new ValidationError(
      `Invalid ${field}: must be one of ${allowed.join(', ')}`,
      { field },
    );
  }
  return value as T;
}
