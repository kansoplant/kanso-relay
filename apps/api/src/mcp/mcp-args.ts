/**
 * Hand-written MCP argument validation (ADR-0010: no zod, business
 * argument failures are `isError` results, not JSON-RPC -32602).
 *
 * This module is the shape-checking half of the MCP surface; the
 * published schemas live in `tools.ts` and the two must agree:
 * `assertKnownArgs` rejects any argument the tool's `tools/list`
 * schema does not declare (REST parity: the global ValidationPipe
 * runs with `forbidNonWhitelisted`), and the `optionalInt` bounds
 * mirror each schema's minimum/maximum. Semantic checks (lease
 * state, asset ownership, envelope bounds) stay in the shared
 * services the REST controllers call — never re-implemented here.
 */
import { ValidationError } from '../common/errors';
import { isUuid } from '../common/validation';
import { MCP_TOOLS } from './tools';

/** Reject arguments not declared in the tool's published schema. */
export function assertKnownArgs(
  toolName: string,
  args: Record<string, unknown>,
): void {
  const tool = MCP_TOOLS.find((t) => t.name === toolName);
  if (!tool) return; // Unknown tool: dispatch answers -32601.
  const declared = new Set(Object.keys(tool.inputSchema.properties));
  for (const field of Object.keys(args)) {
    if (!declared.has(field)) {
      throw new ValidationError(
        `Invalid ${field}: unknown argument for ${toolName}`,
        { field },
      );
    }
  }
}

export function requireString(
  args: Record<string, unknown>,
  field: string,
): string {
  const value = args[field];
  if (typeof value !== 'string' || value.length === 0) {
    throw new ValidationError(`Invalid ${field}: must be a non-empty string`, {
      field,
    });
  }
  return value;
}

export function requireUuid(
  args: Record<string, unknown>,
  field: string,
): string {
  const value = args[field];
  if (!isUuid(value)) {
    throw new ValidationError(`Invalid ${field}: must be a UUID`, { field });
  }
  return value;
}

/**
 * Optional integer argument with the same bounds the published
 * schema declares. `fallback` is returned when the field is absent
 * (pass `undefined` to forward "absent" to the service, e.g. the
 * claim limit whose service-side default is the whole pending set).
 */
export function optionalInt<T extends number | undefined>(
  args: Record<string, unknown>,
  field: string,
  fallback: T,
  bounds: { min?: number; max?: number } = {},
): number | T {
  const value = args[field];
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new ValidationError(`Invalid ${field}: must be an integer`, {
      field,
    });
  }
  if (
    (bounds.min !== undefined && value < bounds.min) ||
    (bounds.max !== undefined && value > bounds.max)
  ) {
    const range =
      bounds.max !== undefined
        ? `${bounds.min ?? '-inf'}..${bounds.max}`
        : `>= ${bounds.min}`;
    throw new ValidationError(`Invalid ${field}: must be ${range}`, { field });
  }
  return value;
}

export function requireStringArray(
  args: Record<string, unknown>,
  field: string,
): string[] {
  const value = args[field];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((item) => typeof item !== 'string')
  ) {
    throw new ValidationError(
      `Invalid ${field}: must be a non-empty array of strings`,
      { field },
    );
  }
  return value as string[];
}

export function optionalEnum<T extends string>(
  args: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
): T | undefined {
  const value = args[field];
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== 'string' ||
    !(allowed as readonly string[]).includes(value)
  ) {
    throw new ValidationError(
      `Invalid ${field}: must be one of ${allowed.join(', ')}`,
      { field },
    );
  }
  return value as T;
}
