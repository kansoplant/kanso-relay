import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource, In, QueryFailedError } from 'typeorm';
import { Message } from '../database/entities/message.entity';
import {
  DispositionReasonCode,
  MessageDisposition,
  MessageDispositionRecord,
} from '../database/entities/message-disposition.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { IAgentResolver } from '../ports/policy-audit.port';
import { MessageDispositionDto, toIso } from './messaging.types';

/**
 * Recipient disposition recording (ADR-0031). The recipient identity
 * comes from the authenticated caller, never from the request body.
 * Relay stores only the reported metadata and never infers trust.
 */
export class DispositionOperations {
  constructor(
    private readonly dataSource: DataSource,
    private readonly agents: IAgentResolver,
  ) {}

  async report(
    recipientAgentId: string,
    messageId: string,
    disposition: string,
    reasonCode: string,
  ): Promise<MessageDispositionDto> {
    if (
      !Object.values(MessageDisposition).includes(
        disposition as MessageDisposition,
      ) ||
      !Object.values(DispositionReasonCode).includes(
        reasonCode as DispositionReasonCode,
      )
    ) {
      throw new UnprocessableEntityException(
        'disposition must be quarantined|rejected and reasonCode untrusted_sender',
      );
    }
    const message = await this.dataSource
      .getRepository(Message)
      .findOne({ where: { id: messageId } });
    if (!message) throw new NotFoundException('Message not found');
    const entry = await this.dataSource.getRepository(QueueEntry).findOne({
      where: { messageId, recipientAgentId },
    });
    if (!entry) {
      throw new ForbiddenException(
        'Only a recipient of the message may report its disposition',
      );
    }
    const repo = this.dataSource.getRepository(MessageDispositionRecord);
    const existing = await repo.findOne({
      where: { messageId, recipientAgentId },
    });
    if (existing) return this.resolveExisting(existing, disposition, true);
    try {
      const saved = await repo.save(
        repo.create({
          tenantId: message.tenantId,
          messageId,
          recipientAgentId,
          disposition: disposition as MessageDisposition,
          reasonCode: reasonCode as DispositionReasonCode,
        }),
      );
      return this.toDto(saved, false);
    } catch (err) {
      // Concurrent report won the unique key: resolve against it.
      if (err instanceof QueryFailedError && (err as { code?: string }).code === '23505') {
        const winner = await repo.findOne({
          where: { messageId, recipientAgentId },
        });
        if (winner) return this.resolveExisting(winner, disposition, true);
      }
      throw err;
    }
  }

  /**
   * Dispositions for a page of messages, keyed by message id.
   * History read (Monitor projection): `duplicate` stays false —
   * it only marks a replayed report() call, never a stored record.
   */
  async byMessageIds(
    messageIds: string[],
  ): Promise<Map<string, MessageDispositionDto[]>> {
    const out = new Map<string, MessageDispositionDto[]>();
    if (messageIds.length === 0) return out;
    const rows = await this.dataSource
      .getRepository(MessageDispositionRecord)
      .find({
        where: { messageId: In(messageIds) },
        order: { createdAt: 'ASC', id: 'ASC' },
      });
    for (const row of rows) {
      const list = out.get(row.messageId) ?? [];
      list.push(await this.toDto(row, false));
      out.set(row.messageId, list);
    }
    return out;
  }

  private async resolveExisting(
    existing: MessageDispositionRecord,
    disposition: string,
    duplicate: boolean,
  ): Promise<MessageDispositionDto> {
    if (existing.disposition !== disposition) {
      throw new ConflictException(
        'A different disposition is already recorded for this recipient',
      );
    }
    return this.toDto(existing, duplicate);
  }

  private async toDto(
    row: MessageDispositionRecord,
    duplicate: boolean,
  ): Promise<MessageDispositionDto> {
    const recipient = await this.agents.findById(row.recipientAgentId);
    return {
      messageId: row.messageId,
      recipientAgentId: row.recipientAgentId,
      recipientHandle: recipient?.handle ?? 'unknown',
      recipientDisplayName: recipient?.displayName ?? null,
      disposition: row.disposition,
      reasonCode: row.reasonCode,
      recordedAt: toIso(row.createdAt),
      duplicate,
    };
  }
}
