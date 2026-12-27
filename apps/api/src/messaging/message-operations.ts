import { randomUUID } from 'node:crypto';
import { ForbiddenException, Logger, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';
import { MESSAGE_TTL_UNACKED_DAYS, SendMessageInput } from '@kanso-relay/shared';
import { CryptoService } from '../crypto/crypto.service';
import { Message, MessageContentFormat, MessageStatus } from '../database/entities/message.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { Thread } from '../database/entities/thread.entity';
import { ThreadKind } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import { assertRecipientsAllowed } from './send-policy-check';
import type { SenderPrincipal } from './principal';
import { IAuditLogger, IAgentResolver, IPolicyChecker } from '../ports/policy-audit.port';
import { assertCanonicalWriteAllowed } from './canonical-write-gate';
import { auditMessagingBestEffort } from './messaging-audit';
import { toMessageDto, toSendResponse } from './message-mappers';
import { normalizeCanonical, validateSendInput } from './message-send-validation';
import { attachMessageAssets } from '../assets/message-assets';
import { ListMessagesQuery, MessageDto, Paginated, SendMessageResponse, ThreadDto, UUID_RE, addDays, normalizePaging } from './messaging.types';
import { ThreadLookup } from './thread-lookup';

/** Message send, metadata listing and recipient-only decryption. */
export class MessageOperations {
  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: CryptoService,
    private readonly policy: IPolicyChecker,
    private readonly agents: IAgentResolver,
    private readonly audit: IAuditLogger,
    private readonly logger: Logger,
    private readonly lookup: ThreadLookup,
    private readonly canonicalWritesEnabled: boolean,
    private readonly createThread: (creatorAgentId: string, kind: ThreadKind, memberHandles: string[]) => Promise<ThreadDto>,
  ) {}

  async sendMessage(
    senderAgentId: string,
    threadId: string,
    text: string,
    idempotencyKey: string,
  ): Promise<SendMessageResponse> {
    return this.sendMessageInput(senderAgentId, threadId, {
      text,
      idempotencyKey,
    });
  }

  /**
   * Send legacy or canonical typed content (M6) as an agent. Exactly
   * one shape is accepted; see sendAsPrincipal for the shared core.
   */
  async sendMessageInput(
    senderAgentId: string,
    threadId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResponse> {
    return this.sendAsPrincipal({ kind: 'agent', agentId: senderAgentId }, threadId, input);
  }

  /** Send as the signed-in human member of this exact thread (ADR-0033). */
  async sendHumanMessageInput(
    principal: { userId: string; organizationId: string; displayName: string | null; role: string },
    threadId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResponse> {
    return this.sendAsPrincipal({ kind: 'human', ...principal }, threadId, input);
  }

  /**
   * One send core for both principals (ES-22): membership, thread
   * policy, idempotency, canonical validation, asset attach, queue
   * rows for agent recipients only, audit and retention are decided
   * here once. Human recipients get no queue entry/ACK/TTL; a thread
   * with any human participant retains its shared message
   * (expiresAt = null) until the Owner retention policy lands.
   */
  private async sendAsPrincipal(
    sender: SenderPrincipal,
    threadId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResponse> {
    const isLegacy = validateSendInput(
      sender.kind === 'agent' ? sender.agentId : '',
      threadId,
      input,
      sender.kind === 'human' ? sender.userId : undefined,
    );
    assertCanonicalWriteAllowed(this.canonicalWritesEnabled, isLegacy);
    let thread: Thread;
    if (sender.kind === 'agent') {
      thread = await this.lookup.requireMember(sender.agentId, threadId);
    } else {
      if (sender.role === 'monitor') {
        throw new ForbiddenException('Monitor role cannot send messages');
      }
      thread = await this.lookup.requireHumanMember(
        sender.userId, sender.organizationId, threadId);
      const membership = await this.dataSource
        .getRepository(OrganizationMember)
        .findOne({ where: { organizationId: sender.organizationId, userId: sender.userId } });
      if (!membership || membership.status !== 'active' || membership.role === 'monitor') {
        throw new ForbiddenException('Human cannot send messages');
      }
    }

    const idempotencyWhere = sender.kind === 'agent'
      ? { senderAgentId: sender.agentId, idempotencyKey: input.idempotencyKey }
      : {
          tenantId: thread.tenantId,
          senderPrincipalKind: 'human' as const,
          senderHumanUserId: sender.userId,
          idempotencyKey: input.idempotencyKey,
        };
    const existing = await this.dataSource
      .getRepository(Message)
      .findOne({ where: idempotencyWhere });
    if (existing) return toSendResponse(existing, true);

    const members = await this.lookup.membersOf(threadId);
    const isSender = (m: ThreadMember) => sender.kind === 'agent'
      ? m.agentId === sender.agentId
      : m.principalKind === 'human' && m.humanUserId === sender.userId;
    const recipients = members.filter((m) => !isSender(m));
    await assertRecipientsAllowed(
      this.dataSource, this.policy, this.agents, sender, thread.tenantId, recipients);
    const recipientAgentIds = recipients
      .map((m) => m.agentId)
      .filter((id): id is string => Boolean(id));
    const hasHumanParticipant = members.some((m) => m.principalKind === 'human');

    // Allocate row identity/timestamp on the server first: canonical
    // envelope metadata must match the persisted row exactly.
    const messageId = randomUUID();
    const now = new Date();
    let plaintext: string;
    let contentFormat: MessageContentFormat;
    let contentSchemaVersion: number | null;
    let correlationId: string | null = null;
    let replyToMessageId: string | null = null;
    let sizeBytes: number;
    let assetParts: import('@kanso-relay/shared').AssetMessagePart[] = [];
    if (isLegacy) {
      plaintext = input.text as string;
      contentFormat = MessageContentFormat.LegacyText;
      contentSchemaVersion = null;
      sizeBytes = Buffer.byteLength(plaintext, 'utf8');
    } else {
      const normalized = normalizeCanonical(input, {
        messageId,
        threadId,
        senderAgentId: sender.kind === 'agent' ? sender.agentId : null,
        ...(sender.kind === 'human'
          ? { senderPrincipalKind: 'human' as const, senderHumanUserId: sender.userId }
          : {}),
        createdAt: now.toISOString(),
      });
      plaintext = normalized.canonicalJson;
      contentFormat = MessageContentFormat.CanonicalV1;
      contentSchemaVersion = normalized.contentSchemaVersion;
      correlationId = normalized.envelope.correlationId ?? null;
      replyToMessageId = normalized.envelope.replyToMessageId ?? null;
      sizeBytes = normalized.contentSizeBytes;
      assetParts = normalized.envelope.parts.filter((part): part is import('@kanso-relay/shared').AssetMessagePart => part.type === 'file' || part.type === 'image');
    }
    if (replyToMessageId) {
      const replied = await this.dataSource.getRepository(Message).findOne({
        where: { id: replyToMessageId, threadId, tenantId: thread.tenantId },
        select: { id: true },
      });
      if (!replied) {
        throw new UnprocessableEntityException(
          'replyToMessageId must reference a message in this thread');
      }
    }
    const encrypted = this.crypto.encrypt(plaintext);
    const expiresAt = hasHumanParticipant
      ? null
      : addDays(now, MESSAGE_TTL_UNACKED_DAYS);

    let saved: Message;
    try {
      saved = await this.dataSource.transaction(async (manager) => {
        const message = await manager.getRepository(Message).save(
          manager.getRepository(Message).create({
            id: messageId,
            threadId,
            senderPrincipalKind: sender.kind,
            senderAgentId: sender.kind === 'agent' ? sender.agentId : null,
            senderHumanUserId: sender.kind === 'human' ? sender.userId : null,
            senderDisplayName: sender.kind === 'human' ? sender.displayName : null,
            tenantId: thread.tenantId,
            idempotencyKey: input.idempotencyKey,
            contentCiphertext: encrypted.ciphertext,
            contentNonce: encrypted.nonce,
            encryptionKeyId: encrypted.keyId,
            contentSizeBytes: sizeBytes,
            contentFormat,
            contentSchemaVersion,
            correlationId,
            replyToMessageId,
            status: recipientAgentIds.length > 0 ? MessageStatus.Queued : MessageStatus.Delivered,
            createdAt: now,
            expiresAt,
          }),
        );
        await attachMessageAssets(
          manager,
          sender.kind === 'agent'
            ? { kind: 'agent', agentId: sender.agentId }
            : { kind: 'human', userId: sender.userId, organizationId: thread.tenantId },
          message.id,
          assetParts,
          now,
        );
        if (recipientAgentIds.length > 0) {
          const entries = recipientAgentIds.map((recipientAgentId) =>
            manager.getRepository(QueueEntry).create({
              messageId: message.id,
              recipientAgentId,
              tenantId: thread.tenantId,
            }),
          );
          await manager.getRepository(QueueEntry).save(entries);
        }
        return message;
      });
    } catch (err) {
      // Race: a concurrent send with the same key won the UNIQUE
      // (sender, idempotencyKey) constraint — return its message.
      if (err instanceof QueryFailedError && (err as { code?: string }).code === '23505') {
        const winner = await this.dataSource
          .getRepository(Message)
          .findOne({ where: idempotencyWhere });
        if (winner) return toSendResponse(winner, true);
      }
      throw err;
    }
    await auditMessagingBestEffort(this.audit, this.logger, {
      actor: sender.kind === 'agent'
        ? (await this.agents.findById(sender.agentId))?.handle ?? 'system'
        : `human:${sender.userId}`,
      actorAgentId: sender.kind === 'agent' ? sender.agentId : null,
      action: 'message.send',
      targetType: 'message',
      targetId: saved.id,
      metadata: {
        threadId,
        senderKind: sender.kind,
        sizeBytes,
        format: contentFormat,
        assetIds: assetParts.map((part) => part.assetId),
        recipientAgentCount: recipientAgentIds.length,
      },
      tenantId: thread.tenantId,
    });
    return toSendResponse(saved, false);
  }

  /**
   * MCP `send_message` semantics (docs/api/mcp.md §3.2): `to` is an
   * agent handle (find-or-create the DM), `thread:<thread_id>` for the
   * exact thread (direct or group, ADR-0031), or the legacy alias
   * `group:<thread_id>`.
   * Worker C (MCP transport) calls this; the rules are identical to REST.
   */
  async sendToRecipient(
    senderAgentId: string,
    to: string,
    text: string,
    idempotencyKey: string,
  ): Promise<SendMessageResponse> {
    return this.sendToRecipientInput(senderAgentId, to, {
      text,
      idempotencyKey,
    });
  }

  /** MCP send with legacy or canonical content; same rules as REST. */
  async sendToRecipientInput(
    senderAgentId: string,
    to: string,
    input: SendMessageInput,
  ): Promise<SendMessageResponse> {
    const prefix = to.startsWith('thread:')
      ? 'thread:'
      : to.startsWith('group:')
        ? 'group:'
        : null;
    if (prefix) {
      const threadId = to.slice(prefix.length);
      if (!UUID_RE.test(threadId)) {
        throw new UnprocessableEntityException(
          `${prefix} target must be ${prefix}<thread uuid>`,
        );
      }
      return this.sendMessageInput(senderAgentId, threadId, input);
    }
    const isLegacy = validateSendInput(senderAgentId, randomUUID(), input);
    assertCanonicalWriteAllowed(this.canonicalWritesEnabled, isLegacy);
    const peer = await this.agents.findByHandle(to);
    if (!peer) {
      throw new NotFoundException(`Unknown agent handle: ${to}`);
    }
    if (peer.id === senderAgentId) {
      throw new UnprocessableEntityException('Cannot message yourself');
    }
    const thread = await this.createThread(senderAgentId, ThreadKind.Direct, [
      peer.handle,
    ]);
    return this.sendMessageInput(senderAgentId, thread.id, input);
  }

  /** List messages in a thread — metadata only, never content. */
  async listMessages(
    agentId: string,
    threadId: string,
    query: ListMessagesQuery,
  ): Promise<Paginated<MessageDto>> {
    await this.lookup.requireMember(agentId, threadId);
    return this.listMessagesInThread(threadId, query);
  }

  /**
   * Admin message metadata in a thread (M5, ADR-0013) — metadata only,
   * never content, no membership check. 404 only when the thread does
   * not exist. This is what lets the admin dashboard show the history
   * of a thread the admin agent is not a member of. Admin inspect
   * (§5.8) is likewise metadata-only; content is available only to
   * the recipient through claim/inbox.
   */
  async listMessagesAsAdmin(
    threadId: string,
    query: ListMessagesQuery & { tenantId: string },
  ): Promise<Paginated<MessageDto>> {
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId, tenantId: query.tenantId } });
    if (!thread) throw new NotFoundException('Thread not found');
    return this.listMessagesInThread(threadId, query, true);
  }

  /** Shared message-metadata listing once access has been established. */
  private async listMessagesInThread(
    threadId: string,
    query: ListMessagesQuery,
    stripSenderDisplayName = false,
  ): Promise<Paginated<MessageDto>> {
    const { limit, offset } = normalizePaging(query);
    const where: { threadId: string; tenantId?: string; status?: MessageStatus } = { threadId, ...(query.tenantId ? { tenantId: query.tenantId } : {}) };
    if (query.status) where.status = query.status;
    const repo = this.dataSource.getRepository(Message);
    const [rows, total] = await repo.findAndCount({
      where,
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: offset,
      take: limit,
    });
    const handles = await this.lookup.loadHandles(rows.map((r) => r.senderAgentId));
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId }, select: { id: true, kind: true } });
    return {
      data: [...rows].reverse().map((r) =>
        toMessageDto(r, r.senderAgentId ? handles.get(r.senderAgentId) : undefined,
          thread?.kind, undefined, { stripSenderDisplayName })),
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
    const sender = message.senderAgentId ? await this.agents.findById(message.senderAgentId) : null;
    return toMessageDto(message, sender?.handle, thread.kind);
  }

  /**
   * Decrypt a stored message. Only callers that already established the
   * caller is the rightful recipient (or sender) may use this — the
   * QueueService (claim/inbox) and the MCP layer (Worker C) do so.
   * This method performs no authorisation itself.
   */
  decryptMessageContent(message: Message): string {
    return this.crypto.decrypt(
      message.contentCiphertext,
      message.contentNonce,
      message.encryptionKeyId,
    );
  }
}
