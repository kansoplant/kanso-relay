import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { MessagePart } from '@kanso-relay/shared';
import { CryptoService } from '../crypto/crypto.service';
import { Message } from '../database/entities/message.entity';
import { IAgentResolver, AGENT_RESOLVER } from '../ports/policy-audit.port';
import { normalizePaging, Paginated, MessageDto, ListQuery } from './messaging.types';
import { toMessageDto } from './message-mappers';
import { projectStoredMessageContent } from './message-content';

export interface ViewerMessage extends MessageDto {
  parts: MessagePart[];
  contentError?: { code: string };
  /** Viewer-scope only (M8.6 PR2); null when the sender has none. */
  senderDisplayName: string | null;
  /** Sender job title (viewer-scope only); null when unset. */
  senderTitle: string | null;
}

/** Reads/decrypts content only after ViewerService has authorized a thread. */
@Injectable()
export class ViewerContentReader {
  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: CryptoService,
    @Inject(AGENT_RESOLVER) private readonly agents: IAgentResolver,
  ) {}

  async readThread(
    threadId: string,
    query: ListQuery,
  ): Promise<Paginated<ViewerMessage>> {
    const { limit, offset } = normalizePaging(query);
    const repo = this.dataSource.getRepository(Message);
    const [rows, total] = await repo.findAndCount({
      where: { threadId },
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: offset,
      take: limit,
    });
    const senders = await this.agents.findByIds(rows.map((row) => row.senderAgentId));
    return {
      data: [...rows].reverse().map((row) => this.project(row, senders.get(row.senderAgentId))),
      total,
      limit,
      offset,
    };
  }

  private project(
    message: Message,
    sender?: { handle: string; displayName: string | null; title?: string | null },
  ): ViewerMessage {
    const metadata = {
      ...toMessageDto(message, sender?.handle),
      senderDisplayName: sender?.displayName ?? null,
      senderTitle: sender?.title ?? null,
    };
    try {
      const plaintext = this.crypto.decrypt(
        message.contentCiphertext,
        message.contentNonce,
        message.encryptionKeyId,
      );
      const content = projectStoredMessageContent(message, plaintext);
      return { ...metadata, parts: content.parts };
    } catch {
      return { ...metadata, parts: [], contentError: { code: 'invalid_message_content' } };
    }
  }
}
