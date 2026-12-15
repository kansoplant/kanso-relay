import { ConflictException, Logger } from '@nestjs/common';

export function readCanonicalWritesEnabled(logger: Logger): boolean {
  const setting = process.env.CANONICAL_WRITES_ENABLED;
  if (setting !== undefined && setting !== 'true' && setting !== 'false') {
    throw new Error('CANONICAL_WRITES_ENABLED must be exactly true or false');
  }
  const enabled = setting === 'true';
  logger.log(`canonical_write_gate=${enabled ? 'enabled' : 'disabled'}`);
  return enabled;
}

export function assertCanonicalWriteAllowed(
  enabled: boolean,
  isLegacy: boolean,
): void {
  if (isLegacy || enabled) return;
  throw new ConflictException('Canonical message writes are disabled');
}
