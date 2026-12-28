import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import type { MessagePart } from '@kanso-relay/shared';
import { CryptoService } from '../crypto/crypto.service';
import { Message } from '../database/entities/message.entity';
import { Thread } from '../database/entities/thread.entity';
import { DispositionOperations } from './disposition-operations';
import { MessageDispositionDto } from './messaging.types';
import { IAgentResolver, AGENT_RESOLVER } from '../ports/policy-audit.port';
import { normalizePaging, Paginated, MessageDto, ListQuery } from './messaging.types';
import { toMessageDto } from './message-mappers';
import { projectStoredMessageContent } from './message-content';
import { DecisionProjection } from '../decisions/decision-projection';
import type { DecisionPrincipal } from '../decisions/decision-access';

export interface ViewerMessage extends MessageDto {
  parts: MessagePart[];
  contentError?: { code: string };
  /** Viewer-scope only (M8.6 PR2); null when the sender has none. */
  senderDisplayName: string | null;
  /** Sender job title (viewer-scope only); null when unset. */
  senderTitle: string | null;
  /** Recipient dispositions (ADR-0031), Monitor-authorized only. */
  dispositions?: MessageDispositionDto[];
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
    options: {
      includeDispositions?: boolean;
      /** Authorised viewer for can_resolve; null = read-only token. */
      viewer?: DecisionPrincipal | null;
    } = {},
  ): Promise<Paginated<ViewerMessage>> {
    const { limit, offset } = normalizePaging(query);
    const repo = this.dataSource.getRepository(Message);
    const [rows, total] = await repo.findAndCount({
      where: { threadId },
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: offset,
      take: limit,
    });
    const senders = await this.agents.findByIds(rows.map((row) => row.senderAgentId).filter((id): id is string => Boolean(id)));
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId }, select: { id: true, kind: true } });
    // Dispositions are Monitor-only metadata (ADR-0031): callers
    // must pass includeDispositions only after Monitor authorization.
    // Participant/Messages reads omit the field entirely.
    const dispositions = options.includeDispositions
      ? await new DispositionOperations(
        this.dataSource,
        this.agents,
      ).byMessageIds(rows.map((row) => row.id))
      : null;
    const projected = [...rows].reverse().map((row) =>
      this.project(
        row,
        row.senderAgentId ? senders.get(row.senderAgentId) : undefined,
        thread?.kind,
        dispositions?.get(row.id),
      ));
    const partsById = new Map(projected.map((m) => [m.id, m.parts]));
    const decisions = await new DecisionProjection(
      this.dataSource, this.crypto,
    ).forMessages(rows, options.viewer ?? null, partsById);
    return {
      data: projected.map((m) => ({
        ...m,
        ...(decisions.has(m.id) ? { decision: decisions.get(m.id) } : {}),
      })),
      total,
      limit,
      offset,
    };
  }

  private project(
    message: Message,
    sender?: { handle: string; displayName: string | null; title?: string | null },
    threadKind?: Thread['kind'],
    dispositions?: MessageDispositionDto[],
  ): ViewerMessage {
    const metadata = {
      ...toMessageDto(message, sender?.handle, threadKind, sender),
      senderDisplayName: message.senderPrincipalKind === 'human'
        ? (message.senderDisplayName ?? null)
        : (sender?.displayName ?? null),
      senderTitle: message.senderPrincipalKind === 'human'
        ? null
        : (sender?.title ?? null),
      ...(dispositions ? { dispositions } : {}),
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
