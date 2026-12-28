import { NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { CryptoService } from '../crypto/crypto.service';
import { DecisionProjection } from '../decisions/decision-projection';
import type { DecisionPrincipal } from '../decisions/decision-access';
import { Message, MessageStatus } from '../database/entities/message.entity';
import { Thread } from '../database/entities/thread.entity';
import { IAgentResolver } from '../ports/policy-audit.port';
import { toMessageDto } from './message-mappers';
import {
  ListMessagesQuery,
  MessageDto,
  normalizePaging,
  Paginated,
} from './messaging.types';
import { ThreadLookup } from './thread-lookup';

/**
 * Message metadata reads (split from MessageOperations, ES-21).
 * Member reads carry the server-computed decision DTO for the
 * viewing agent; admin reads are metadata-only and never carry
 * decision state or content.
 */
export class MessageReads {
  private readonly decisions: DecisionProjection;

  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: CryptoService,
    private readonly agents: IAgentResolver,
    private readonly lookup: ThreadLookup,
  ) {
    this.decisions = new DecisionProjection(dataSource, crypto);
  }

  async listMessages(
    agentId: string,
    threadId: string,
    query: ListMessagesQuery,
  ): Promise<Paginated<MessageDto>> {
    const thread = await this.lookup.requireMember(agentId, threadId);
    return this.listInThread(threadId, query, {
      kind: 'agent',
      id: agentId,
      tenantId: thread.tenantId,
    });
  }

  /** Admin metadata listing: no membership, no content, no decision. */
  async listMessagesAsAdmin(
    threadId: string,
    query: ListMessagesQuery & { tenantId: string },
  ): Promise<Paginated<MessageDto>> {
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId, tenantId: query.tenantId } });
    if (!thread) throw new NotFoundException('Thread not found');
    return this.listInThread(threadId, query, null, true);
  }

  private async listInThread(
    threadId: string,
    query: ListMessagesQuery,
    viewer: DecisionPrincipal | null,
    stripSenderDisplayName = false,
  ): Promise<Paginated<MessageDto>> {
    const { limit, offset } = normalizePaging(query);
    const where: {
      threadId: string;
      tenantId?: string;
      status?: MessageStatus;
    } = {
      threadId,
      ...(query.tenantId ? { tenantId: query.tenantId } : {}),
    };
    if (query.status) where.status = query.status;
    const repo = this.dataSource.getRepository(Message);
    const [rows, total] = await repo.findAndCount({
      where,
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: offset,
      take: limit,
    });
    const handles = await this.lookup.loadHandles(
      rows.map((r) => r.senderAgentId),
    );
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId }, select: { id: true, kind: true } });
    const decisions = viewer
      ? await this.decisions.forMessages(rows, viewer)
      : new Map();
    return {
      data: [...rows].reverse().map((r) => ({
        ...toMessageDto(
          r,
          r.senderAgentId ? handles.get(r.senderAgentId) : undefined,
          thread?.kind,
          undefined,
          { stripSenderDisplayName },
        ),
        ...(decisions.has(r.id) ? { decision: decisions.get(r.id) } : {}),
      })),
      total,
      limit,
      offset,
    };
  }

  /** One message's metadata — caller must be a thread member. */
  async getMessage(agentId: string, messageId: string): Promise<MessageDto> {
    const message = await this.dataSource
      .getRepository(Message)
      .findOne({ where: { id: messageId } });
    if (!message) throw new NotFoundException('Message not found');
    const thread = await this.lookup.requireMember(agentId, message.threadId);
    const sender = message.senderAgentId
      ? await this.agents.findById(message.senderAgentId)
      : null;
    const decisions = await this.decisions.forMessages([message], {
      kind: 'agent',
      id: agentId,
      tenantId: thread.tenantId,
    });
    return {
      ...toMessageDto(message, sender?.handle, thread.kind),
      ...(decisions.has(message.id)
        ? { decision: decisions.get(message.id) }
        : {}),
    };
  }

  /**
   * Decrypt a stored message. Only callers that already established
   * the caller is the rightful recipient (or sender) may use this;
   * this method performs no authorisation itself.
   */
  decryptMessageContent(message: Message): string {
    return this.crypto.decrypt(
      message.contentCiphertext,
      message.contentNonce,
      message.encryptionKeyId,
    );
  }
}
