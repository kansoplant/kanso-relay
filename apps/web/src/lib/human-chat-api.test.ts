/** Human-chat write client: cookie-only contract, simulated data. */
import { describe, expect, it, vi } from 'vitest';
import type { AssetDto } from '@kanso-relay/shared';
import { HumanChatApi, humanMessageParts } from './human-chat-api';
import type { RelayApiClient } from './api';

const KEY = '550e8400-e29b-41d4-a716-446655440000';
const ASSET: AssetDto = {
  id: '3f8a2c1e-0000-4000-8000-000000000040',
  owner: {
    kind: 'human', id: 'user-1', agentId: null,
    userId: 'user-1', handle: null, displayName: 'Owner',
    title: null,
  },
  ownerAgentId: null, ownerUserId: 'user-1',
  filename: 'dac-ta.pdf',
  mimeType: 'application/pdf', detectedMimeType: 'application/pdf',
  sizeBytes: 4, sha256: 'a'.repeat(64), status: 'ready',
  chunkSizeBytes: 1024 * 1024, totalChunks: 1, receivedChunks: [0],
  width: null, height: null, attachedAt: null, expiresAt: null,
  createdAt: '2026-12-27T00:00:00.000Z',
  updatedAt: '2026-12-27T00:00:00.000Z',
};

function clientWith(request: ReturnType<typeof vi.fn>) {
  return { request } as unknown as RelayApiClient;
}

describe('human chat api (simulated)', () => {
  it('sends canonical parts with idempotency key, cookie only', async () => {
    const request = vi.fn(async () => ({ messageId: 'm1' }));
    const api = new HumanChatApi(clientWith(request));
    await api.sendMessage('thread 1', {
      text: '  Chào Hanah  ', idempotencyKey: KEY,
      replyToMessageId: '3f8a2c1e-0000-4000-8000-000000000030',
    });
    expect(request).toHaveBeenCalledWith(
      '/human/threads/thread%201/messages', {
        method: 'POST', credentials: 'include',
        body: JSON.stringify({
          schemaVersion: 1,
          parts: [{ type: 'text', text: 'Chào Hanah' }],
          idempotencyKey: KEY,
          replyToMessageId: '3f8a2c1e-0000-4000-8000-000000000030',
        }),
      });
  });

  it('creates a DM/group thread with kind + agent handles, cookie only', async () => {
    const request = vi.fn(async () => ({ id: 't-new', kind: 'group' }));
    const api = new HumanChatApi(clientWith(request));
    await api.createThread({
      kind: 'group',
      memberAgentHandles: ['muse-hanah', 'muse-peter'],
    });
    expect(request).toHaveBeenCalledWith('/human/threads', {
      method: 'POST', credentials: 'include',
      body: JSON.stringify({
        kind: 'group',
        memberAgentHandles: ['muse-hanah', 'muse-peter'],
      }),
    });
  });

  it('rejects an empty send before any request', async () => {
    const request = vi.fn(async () => ({}));
    const api = new HumanChatApi(clientWith(request));
    await expect(api.sendMessage('t1', {
      text: '   ', idempotencyKey: KEY,
    })).rejects.toMatchObject({ status: 422 });
    expect(request).not.toHaveBeenCalled();
  });

  it('attachment-only parts reference the uploaded asset', () => {
    const parts = humanMessageParts({
      idempotencyKey: KEY,
      attachments: [{
        type: 'file', assetId: ASSET.id, filename: ASSET.filename,
        mimeType: ASSET.mimeType, sizeBytes: ASSET.sizeBytes,
        sha256: ASSET.sha256,
      }],
    });
    expect(parts).toEqual([expect.objectContaining({
      type: 'file', assetId: ASSET.id,
    })]);
  });

  it('uploads chunks then completes, returning a file part', async () => {
    const request = vi.fn(async (...args: [string, RequestInit?]) => (
      args[0].endsWith('/complete') ? ASSET
        : { ...ASSET, status: 'uploading' }));
    const fetchImpl = vi.fn(async () => new Response(null,
      { status: 200 }));
    const api = new HumanChatApi(
      clientWith(request), fetchImpl as unknown as typeof fetch);
    const file = new File(['%PDF'], 'dac-ta.pdf',
      { type: 'application/pdf' });
    const part = await api.uploadAttachment(file);
    expect(part).toMatchObject({
      type: 'file', assetId: ASSET.id, filename: 'dac-ta.pdf',
    });
    expect(request).toHaveBeenNthCalledWith(1,
      '/human/assets/uploads', expect.objectContaining({
        method: 'POST', credentials: 'include',
      }));
    const createBody = JSON.parse(
      (request.mock.calls[0][1] as RequestInit).body as string) as
      Record<string, unknown>;
    expect(createBody).toMatchObject({
      filename: 'dac-ta.pdf', mimeType: 'application/pdf',
      sizeBytes: 4,
    });
    expect(createBody.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(fetchImpl).toHaveBeenCalledWith(
      expect.stringContaining(
        `/human/assets/${ASSET.id}/chunks/0`),
      expect.objectContaining({
        method: 'PUT', credentials: 'include',
      }));
    expect(request).toHaveBeenNthCalledWith(2,
      `/human/assets/${ASSET.id}/complete`,
      expect.objectContaining({ method: 'POST' }));
  });

  it('image assets become image parts with verified dimensions', async () => {
    const image: AssetDto = {
      ...ASSET, filename: 'anh.png', mimeType: 'image/png',
      detectedMimeType: 'image/png', width: 800, height: 600,
    };
    const request = vi.fn(async (...args: [string, RequestInit?]) => (
      args[0].endsWith('/complete') ? image
        : { ...image, status: 'uploading' }));
    const api = new HumanChatApi(clientWith(request),
      (async () => new Response(null, { status: 200 })) as typeof fetch);
    const part = await api.uploadAttachment(
      new File(['png'], 'anh.png', { type: 'image/png' }));
    expect(part).toMatchObject({
      type: 'image', width: 800, height: 600,
    });
  });

  it('chunk failure surfaces the server message and status', async () => {
    const request = vi.fn(async () => ({ ...ASSET, status: 'uploading' }));
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({
      error: { code: 'FORBIDDEN', message: 'Không có quyền tải tệp.' },
    }), { status: 403, headers: { 'Content-Type': 'application/json' } }));
    const api = new HumanChatApi(
      clientWith(request), fetchImpl as unknown as typeof fetch);
    await expect(api.uploadAttachment(
      new File(['x'], 'a.txt', { type: 'text/plain' })))
      .rejects.toMatchObject({
        status: 403, message: 'Không có quyền tải tệp.',
      });
  });
});
