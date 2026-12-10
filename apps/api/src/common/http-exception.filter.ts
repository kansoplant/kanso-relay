/**
 * Global exception filter — the last mile of the standard error shape
 * (rest.md §3). Every error thrown anywhere in the API becomes
 * `{ error: { code, message, details? } }` with the contract HTTP
 * status; no stack trace, token, or message content is ever returned.
 *
 * Mapping lives in `relay-error.ts` (shared with the MCP tool layer).
 *
 * MCP transport (`POST /mcp`) is special: the SDK owns JSON-RPC
 * framing, so this filter only ever sees errors raised *before* the
 * SDK takes over — in practice a body that Express could not parse as
 * JSON. That is a JSON-RPC parse error (`-32700`, HTTP 400). Any other
 * error escaping the MCP controller is an internal protocol failure
 * (`-32603`).
 */
import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { toRelayError } from './relay-error';

@Catch()
export class RelayExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request>();
    const res = ctx.getResponse<Response>();
    if (res.headersSent) {
      return;
    }

    if (req.path === '/mcp' || req.path.startsWith('/mcp/')) {
      // The SDK owns JSON-RPC framing, so this filter only ever sees
      // errors raised *before* the SDK takes over — in practice a body
      // Express could not parse as JSON. That is a JSON-RPC parse
      // error (`-32700`, HTTP 400). NOTE: the check uses the ORIGINAL
      // status (400): `toRelayError` maps 400 -> 422 for REST, which
      // must not leak into this branch.
      if (
        exception instanceof HttpException &&
        exception.getStatus() === HttpStatus.BAD_REQUEST
      ) {
        res.status(HttpStatus.BAD_REQUEST).json({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        });
        return;
      }
      // Anything else reaching the filter from /mcp is a transport-level
      // failure (`-32603`).
      const mapped = toRelayError(exception);
      res.status(mapped.status).json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32603,
          message: mapped.error.message,
          data: { code: mapped.error.code },
        },
      });
      return;
    }

    const mapped = toRelayError(exception);
    res.status(mapped.status).json({ error: mapped.error });
  }
}
