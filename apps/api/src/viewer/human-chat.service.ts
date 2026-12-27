/**
 * Human chat mutations (ADR-0033): thin orchestration over the
 * shared messaging/assets cores with the human rate limit and
 * metadata-only audit. No business rules are duplicated here —
 * membership/policy/idempotency live in MessagingService, asset
 * ownership/verification in AssetsService.
 */
import { HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { CreateAssetUploadInput, SendMessageInput } from '@kanso-relay/shared';
import { AssetsService } from '../assets/assets.service';
import { AuditService } from '../audit/audit.service';
import { RateLimiterService } from '../auth/rate-limiter.service';
import { ThreadKind } from '../database/entities/thread.entity';
import type { HumanPrincipal } from '../identity/human-principal';
import { InviteError } from '../identity/invite.types';
import type { CreateHumanThreadDto } from '../messaging/dto/human-chat.dto';
import { MessagingService } from '../messaging/messaging.service';

@Injectable()
export class HumanChatService {
  constructor(
    private readonly messaging: MessagingService,
    private readonly assets: AssetsService,
    private readonly audit: AuditService,
    private readonly rateLimiter: RateLimiterService,
  ) {}

  private guard(principal: HumanPrincipal): void {
    if (principal.role === 'monitor') {
      throw new InviteError(
        HttpStatus.FORBIDDEN,
        'messages_forbidden',
        'Monitor role cannot send messages',
      );
    }
    const key = `human:${principal.organizationId}:${principal.userId}`;
    if (!this.rateLimiter.consume(key)) {
      throw new HttpException('rate_limited', HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  createThread(principal: HumanPrincipal, dto: CreateHumanThreadDto) {
    this.guard(principal);
    return this.messaging.createHumanThread(principal, {
      kind: dto.kind as ThreadKind,
      memberAgentHandles: dto.memberAgentHandles,
      memberUserIds: dto.memberUserIds,
    });
  }

  sendMessage(
    principal: HumanPrincipal,
    threadId: string,
    input: SendMessageInput,
  ) {
    this.guard(principal);
    return this.messaging.sendHumanMessageInput(principal, threadId, input);
  }

  async createAssetUpload(
    principal: HumanPrincipal,
    input: CreateAssetUploadInput,
  ) {
    this.guard(principal);
    const asset = await this.assets.createHumanUpload(principal, input);
    await this.audit.record({
      actor: `human:${principal.userId}`,
      action: 'human.asset.upload',
      targetType: 'asset',
      targetId: asset.id,
      metadata: { sizeBytes: asset.sizeBytes, mimeType: asset.mimeType },
      tenantId: principal.organizationId,
    });
    return asset;
  }

  putAssetChunk(
    principal: HumanPrincipal,
    assetId: string,
    index: number,
    body: AsyncIterable<Buffer>,
    contentLength?: number,
  ) {
    this.guard(principal);
    return this.assets.putHumanChunkStream(
      principal, assetId, index, body, contentLength);
  }

  async completeAsset(principal: HumanPrincipal, assetId: string) {
    this.guard(principal);
    const asset = await this.assets.completeHuman(principal, assetId);
    await this.audit.record({
      actor: `human:${principal.userId}`,
      action: 'human.asset.complete',
      targetType: 'asset',
      targetId: asset.id,
      metadata: {
        sizeBytes: asset.sizeBytes,
        mimeType: asset.detectedMimeType ?? asset.mimeType,
      },
      tenantId: principal.organizationId,
    });
    return asset;
  }

  assetMetadata(principal: HumanPrincipal, assetId: string) {
    if (principal.role === 'monitor') {
      throw new InviteError(
        HttpStatus.FORBIDDEN,
        'messages_forbidden',
        'Monitor role cannot open Messages',
      );
    }
    return this.assets.getHumanMetadata(principal, assetId);
  }
}
