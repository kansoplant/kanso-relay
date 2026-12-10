/**
 * Unit tests for the REST/MCP error mapping (rest.md §3).
 * The contract shape is `{ error: { code, message, details? } }` — no
 * stack trace, token, or message content in any error body.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { toRelayError } from './relay-error';
import {
  DuplicateError,
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
} from './errors';

describe('toRelayError', () => {
  it('passes RelayApiError through with its code, status and details', () => {
    const mapped = toRelayError(
      new UnauthorizedError('Invalid token', { agentId: 'a1' }),
    );
    expect(mapped).toEqual({
      status: 401,
      error: {
        code: 'UNAUTHORIZED',
        message: 'Invalid token',
        details: { agentId: 'a1' },
      },
    });
  });

  it('maps Nest NotFound/Forbidden/Conflict to the Relay codes', () => {
    expect(toRelayError(new NotFoundException('Thread not found'))).toEqual({
      status: 404,
      error: { code: 'NOT_FOUND', message: 'Thread not found' },
    });
    expect(toRelayError(new ForbiddenException('Nope'))).toEqual({
      status: 403,
      error: { code: 'FORBIDDEN', message: 'Nope' },
    });
    expect(toRelayError(new ConflictException('Already a member'))).toEqual({
      status: 409,
      error: { code: 'DUPLICATE_REQUEST', message: 'Already a member' },
    });
  });

  it('maps Nest 422 and 400 to VALIDATION_ERROR (the contract has no 400)', () => {
    expect(
      toRelayError(new UnprocessableEntityException('text must not be empty')),
    ).toEqual({
      status: 422,
      error: { code: 'VALIDATION_ERROR', message: 'text must not be empty' },
    });
    // A Nest 400 (e.g. ValidationPipe) becomes 422, not 400.
    expect(toRelayError(new BadRequestException('bad input'))).toEqual({
      status: 422,
      error: { code: 'VALIDATION_ERROR', message: 'bad input' },
    });
  });

  it('joins class-validator message arrays into one message', () => {
    const err = new BadRequestException({
      message: ['handle must be a lowercase slug', 'displayName too long'],
      error: 'Bad Request',
      statusCode: 400,
    });
    expect(toRelayError(err)).toEqual({
      status: 422,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'handle must be a lowercase slug; displayName too long',
      },
    });
  });

  it('maps a plain error carrying a numeric HTTP status (body-parser 413)', () => {
    const tooLarge = new Error('request entity too large') as Error & {
      status: number;
    };
    tooLarge.status = 413;
    expect(toRelayError(tooLarge)).toEqual({
      status: 422,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'request entity too large',
      },
    });
  });

  it('maps unknown errors and 5xx to a generic INTERNAL_ERROR', () => {
    expect(toRelayError(new Error('SELECT failed: secret'))).toEqual({
      status: 500,
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
    expect(
      toRelayError(
        new HttpException('boom', HttpStatus.INTERNAL_SERVER_ERROR),
      ),
    ).toEqual({
      status: 500,
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
  });

  it('keeps the other Relay error classes intact', () => {
    expect(toRelayError(new ValidationError('bad', { field: 'x' })).error.code).toBe(
      'VALIDATION_ERROR',
    );
    expect(toRelayError(new DuplicateError('dup')).status).toBe(409);
    expect(toRelayError(new ForbiddenError('no')).status).toBe(403);
  });
});
