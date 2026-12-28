import { HttpStatus } from '@nestjs/common';
import type { DecisionErrorCode } from '@kanso-relay/shared';
import { RelayApiError } from '../common/errors';

/**
 * Decision error with the stable spec §4.8 code as the Relay error
 * code itself (`{ error: { code: 'decision_expired', ... } }`), so
 * REST and MCP clients branch on one name. HTTP status is the
 * closest contract status; the code is the authority.
 */
const STATUS: Record<DecisionErrorCode, HttpStatus> = {
  decision_not_found: HttpStatus.NOT_FOUND,
  decision_forbidden: HttpStatus.FORBIDDEN,
  decision_already_resolved: HttpStatus.CONFLICT,
  decision_expired: HttpStatus.CONFLICT,
  decision_cancelled: HttpStatus.CONFLICT,
  decision_option_invalid: HttpStatus.UNPROCESSABLE_ENTITY,
  decision_idempotency_conflict: HttpStatus.CONFLICT,
  decision_response_forbidden: HttpStatus.FORBIDDEN,
  decision_schema_unsupported: HttpStatus.UNPROCESSABLE_ENTITY,
  decision_validation_failed: HttpStatus.UNPROCESSABLE_ENTITY,
};

export class DecisionError extends RelayApiError {
  declare readonly code: DecisionErrorCode;

  constructor(code: DecisionErrorCode, message: string) {
    super(code, STATUS[code], message);
    this.name = 'DecisionError';
  }
}

export function decisionError(
  code: DecisionErrorCode,
  message: string,
): DecisionError {
  return new DecisionError(code, message);
}
