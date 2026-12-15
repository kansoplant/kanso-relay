import type { Response } from 'express';

/** JSON-RPC request id from an already-parsed body, or null. */
export function jsonRpcId(body: unknown): string | number | null {
  if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
    const id = (body as { id?: unknown }).id;
    if (typeof id === 'string' || typeof id === 'number') return id;
  }
  return null;
}

export function sendTransportError(
  res: Response,
  httpStatus: number,
  message: string,
  relayCode: string,
  requestId: string | number | null,
): void {
  if (res.headersSent) return;
  res.status(httpStatus).json({
    jsonrpc: '2.0',
    id: requestId,
    error: { code: -32000, message, data: { code: relayCode } },
  });
}
