/**
 * Human chat write client (human-chat plan v0.1, slice 2 UI).
 *
 * Cookie session only — never an Authorization header, never an
 * agent token in the browser. The write surface mirrors the
 * existing human read surface and the agent asset flow:
 *
 *   POST /human/threads                      create DM/group
 *   POST /human/threads/:threadId/messages   send (canonical v1)
 *   POST /human/assets/uploads               start chunked upload
 *   PUT  /human/assets/:id/chunks/:index     raw chunk
 *   POST /human/assets/:id/complete          verify -> ready
 *
 * Sending uses the same canonical envelope as agent sends
 * (`schemaVersion: 1`, typed `parts`, client-generated UUID
 * `idempotencyKey`, optional `replyToMessageId`); file/image
 * parts only reference an asset already uploaded over REST by
 * `assetId` — binary never travels inside the message. A retry
 * of the same payload reuses the same idempotency key, so a
 * double tap or a flaky network cannot create two messages.
 * The server stays authoritative for membership, allowlist,
 * rate limits, real MIME type and size; the client checks here
 * only fail fast with a readable message.
 */
import {
  ASSET_LIMITS, type AssetDto, type AssetMessagePart,
  type CreateHumanThreadRequest, type MessagePart,
  type SendMessageResponse, type ThreadDto,
} from '@kanso-relay/shared';
import { ApiError, getApiBaseUrl, RelayApiClient } from './api';

export type { AssetMessagePart, SendMessageResponse };

export interface SendHumanMessageInput {
  /** Trimmed by the caller; omitted/blank = attachment-only. */
  text?: string;
  attachments?: AssetMessagePart[];
  /** UUID, stable across retries of the same payload. */
  idempotencyKey: string;
  replyToMessageId?: string;
}

function post(body: unknown): RequestInit {
  return {
    method: 'POST', credentials: 'include',
    body: JSON.stringify(body),
  };
}

/** Canonical parts for one send; text first, then attachments. */
export function humanMessageParts(
  input: SendHumanMessageInput,
): MessagePart[] {
  const text = input.text?.trim() ?? '';
  return [
    ...(text ? [{ type: 'text' as const, text }] : []),
    ...(input.attachments ?? []),
  ];
}

async function fileBytes(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer();
  }
  // Older engines / jsdom: FileReader is the portable path.
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

async function sha256Hex(file: File): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256', await fileBytes(file));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Asset part referencing a verified (`ready`) uploaded asset. */
export function assetPartFromDto(asset: AssetDto): AssetMessagePart {
  const mimeType = asset.detectedMimeType ?? asset.mimeType;
  const base = {
    assetId: asset.id, filename: asset.filename, mimeType,
    sizeBytes: asset.sizeBytes, sha256: asset.sha256,
  };
  if (mimeType.startsWith('image/')) {
    return {
      type: 'image', ...base,
      ...(asset.width && asset.height
        ? { width: asset.width, height: asset.height } : {}),
    };
  }
  return { type: 'file', ...base };
}

export class HumanChatApi {
  private readonly client: RelayApiClient;
  private readonly fetchImpl: typeof fetch;

  constructor(client?: RelayApiClient, fetchImpl?: typeof fetch) {
    this.client = client
      ?? new RelayApiClient({ baseUrl: getApiBaseUrl() });
    this.fetchImpl = fetchImpl ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Create a DM (one agent handle) or group (several) as the
   * signed-in human; the creator is added server-side and an
   * existing DM for the pair is reopened. The server stays
   * authoritative for role (Owner-only in v0.1), tenant and
   * member policy — the client only sends kind + handles.
   */
  createThread(
    input: CreateHumanThreadRequest,
  ): Promise<ThreadDto> {
    return this.client.request<ThreadDto>(
      '/human/threads', post(input));
  }

  /** Send one message into a thread the human is a member of. */
  sendMessage(
    threadId: string, input: SendHumanMessageInput,
  ): Promise<SendMessageResponse> {
    const parts = humanMessageParts(input);
    if (parts.length === 0) {
      return Promise.reject(new ApiError(
        'VALIDATION_ERROR', 422, 'Tin nhắn đang trống.'));
    }
    if ((input.attachments?.length ?? 0)
      > ASSET_LIMITS.maxAssetsPerMessage) {
      return Promise.reject(new ApiError(
        'VALIDATION_ERROR', 422,
        `Tối đa ${ASSET_LIMITS.maxAssetsPerMessage} tệp mỗi tin nhắn.`));
    }
    return this.client.request<SendMessageResponse>(
      `/human/threads/${encodeURIComponent(threadId)}/messages`,
      post({
        schemaVersion: 1, parts,
        idempotencyKey: input.idempotencyKey,
        ...(input.replyToMessageId
          ? { replyToMessageId: input.replyToMessageId } : {}),
      }));
  }

  /**
   * Chunked upload through the same asset gate as agent uploads
   * (real MIME/size/SHA-256 verified server-side at complete).
   * Resolves to the message part referencing the ready asset.
   */
  async uploadAttachment(file: File): Promise<AssetMessagePart> {
    if (file.size === 0) {
      throw new ApiError(
        'VALIDATION_ERROR', 422, `Tệp “${file.name}” đang trống.`);
    }
    if (file.size > ASSET_LIMITS.maxFileBytes) {
      throw new ApiError('VALIDATION_ERROR', 422,
        `Tệp “${file.name}” vượt giới hạn 50 MiB.`);
    }
    const chunkSizeBytes = ASSET_LIMITS.defaultChunkBytes;
    const created = await this.client.request<AssetDto>(
      '/human/assets/uploads', post({
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: file.size,
        sha256: await sha256Hex(file),
        chunkSizeBytes,
      }));
    const totalChunks = Math.ceil(file.size / chunkSizeBytes);
    for (let index = 0; index < totalChunks; index += 1) {
      const chunk = file.slice(
        index * chunkSizeBytes, (index + 1) * chunkSizeBytes);
      await this.putChunk(created.id, index, chunk);
    }
    const ready = await this.client.request<AssetDto>(
      `/human/assets/${encodeURIComponent(created.id)}/complete`,
      post({}));
    if (ready.status !== 'ready') {
      throw new ApiError('VALIDATION_ERROR', 422,
        `Tệp “${file.name}” không qua được kiểm tra loại tệp.`);
    }
    return assetPartFromDto(ready);
  }

  /** Raw chunk PUT: bypasses the JSON client, cookie only. */
  private async putChunk(
    assetId: string, index: number, chunk: Blob,
  ): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${getApiBaseUrl()}/human/assets/`
        + `${encodeURIComponent(assetId)}/chunks/${index}`,
        {
          method: 'PUT', credentials: 'include',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: chunk,
        });
    } catch (err) {
      throw new ApiError('NETWORK_ERROR', 0,
        err instanceof Error
          ? `Không tải được tệp: ${err.message}`
          : 'Không tải được tệp.');
    }
    if (response.ok) return;
    let message = `Tải tệp thất bại (HTTP ${response.status}).`;
    try {
      const body = await response.json() as {
        error?: { message?: string };
      };
      if (body.error?.message) message = body.error.message;
    } catch { /* keep the status-based message */ }
    throw new ApiError(
      response.status === 429 ? 'RATE_LIMITED'
        : response.status === 403 ? 'FORBIDDEN'
          : response.status === 401 ? 'UNAUTHORIZED'
            : 'VALIDATION_ERROR',
      response.status, message);
  }
}
