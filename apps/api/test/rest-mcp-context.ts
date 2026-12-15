import request from 'supertest';

export interface RestMcpContext {
  http: ReturnType<typeof request>;
  req: () => ReturnType<typeof request>;
  mcp: (token: string, body: Record<string, unknown>) => request.Test;
  mcpTool: (
    token: string,
    id: number,
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ isError?: boolean; data: unknown; raw: unknown }>;
  hanahToken: string;
  peterToken: string;
  ethanToken: string;
  outsiderToken: string;
  hanahId: string;
  peterId: string;
  ethanId: string;
  dmThreadId: string;
  dmMessageId: string;
  groupThreadId: string;
  groupMessageId: string;
}
