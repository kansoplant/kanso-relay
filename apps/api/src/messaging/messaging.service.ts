import { randomUUID } from 'node:crypto';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { DataSource, QueryFailedError } from 'typeorm';
import {
  MAX_CLAIM_LIMIT,
  MAX_MESSAGE_BYTES,
  MESSAGE_ENVELOPE_EXTENSION_REGISTRY,
  MESSAGE_TTL_UNACKED_DAYS,
  MessageEnvelopeError,
  normalizeSendMessageInput,
  SendMessageInput,
} from '@kanso-relay/shared';
import { ValidationError } from '../common/errors';
import { CryptoService } from '../crypto/crypto.service';
import {
  Message,
  MessageContentFormat,
  MessageStatus,
} from '../database/entities/message.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { Thread, ThreadKind } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import {
  AGENT_RESOLVER,
  AUDIT_LOGGER,
  IAuditLogger,
  IAgentResolver,
  IPolicyChecker,
  POLICY_CHECKER,
} from '../ports/policy-audit.port';

/** Mirrors `ThreadMemberDto` in `@kanso-relay/shared` (not importable here). */
export interface ThreadMemberDto {
  id: string;
  threadId: string;
  agentId: string;
  agentHandle: string;
  joinedAt: string;
}

/** Mirrors `ThreadDto` in `@kanso-relay/shared`. */
export interface ThreadDto {
  id: string;
  kind: ThreadKind;
  createdByAgentId: string | null;
  members: ThreadMemberDto[];
  createdAt: string;
  updatedAt: string;
}

/** Mirrors `MessageDto` in `@kanso-relay/shared` — metadata only, no content. */
export interface MessageDto {
  id: string;
  threadId: string;
  senderAgentId: string;
  senderHandle: string;
  status: MessageStatus;
  contentSizeBytes: number;
  contentFormat: MessageContentFormat;
  contentSchemaVersion: number | null;
  correlationId: string | null;
  replyToMessageId: string | null;
  createdAt: string;
  ackedAt: string | null;
  expiresAt: string;
}

/** Mirrors `SendMessageResponse` in `@kanso-relay/shared`. */
export interface SendMessageResponse {
  messageId: string;
  threadId: string;
  status: MessageStatus;
  duplicate: boolean;
  contentFormat: MessageContentFormat;
  contentSchemaVersion: number | null;
  createdAt: string;
  expiresAt: string;
}

export interface ListQuery {
  limit?: number;
  offset?: number;
}

export interface ListMessagesQuery extends ListQuery {
  status?: MessageStatus;
}

export interface Paginated<T> {
  data: T[];
  total: number;
  limit: number;
  offset: number;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function toIso(d: Date | string): string {
  return d instanceof Date ? d.toISOString() : new Date(d).toISOString();
}

/**
 * MessagingService — threads and messages (service layer only, no HTTP).
 *
 * Owns `threads`, `thread_members` and `messages`. Queue entries for a
 * send are created here in the SAME transaction as the message row
 * (ARCHITECTURE.md §3: either all stored or none).
 *
 * Rules enforced here (docs/api/rest.md §5.5–§5.6):
 * - DM: exactly 2 members; a DM for the same pair returns the existing
 *   thread instead of creating a duplicate (pre-check via
 *   `findDmThread` + DB partial unique index `UQ_threads_dm_pair` on
 *   the canonical pair + 23505 race handling in `createThread`).
 * - Only members see a thread; non-members get 404 (existence not leaked).
 *   Admin scope is the exception (M5, ADR-0013): `listAllThreads`,
 *   `getThreadAsAdmin` and `listMessagesAsAdmin` return metadata of
 *   every thread with no membership check — metadata only, never
 *   content; they are reachable only through `/admin/*` (AdminGuard).
 * - Adding a member to a DM -> 422; adding an existing member -> 409.
 * - Send: sender must be a member; `idempotencyKey` (UUID) required;
 *   empty or > 256 KiB text -> 422; allowlist via `IPolicyChecker`
 *   (default allows all — see ports file, TODO at merge).
 * - Dedup: same (`senderAgentId`, `idempotencyKey`) returns the stored
 *   message with `duplicate: true` and creates nothing (DB UNIQUE
 *   constraint + race handling on insert).
 * - Content is encrypted with `CryptoService` before storage; only
 *   ciphertext/nonce/keyId are stored, never plaintext.
 * - One queue entry per recipient except the sender;
 *   `expiresAt = createdAt + 7 days`.
 *
 * Delivery guarantee: at-least-once with idempotent processing.
 * This service never claims exactly-once delivery.
 */
@Injectable()
export class MessagingService {
  private readonly logger = new Logger(MessagingService.name);
  private readonly canonicalWritesEnabled: boolean;

  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: CryptoService,
    @Inject(POLICY_CHECKER) private readonly policy: IPolicyChecker,
    @Inject(AGENT_RESOLVER) private readonly agents: IAgentResolver,
    @Inject(AUDIT_LOGGER) private readonly audit: IAuditLogger,
  ) {
    const setting = process.env.CANONICAL_WRITES_ENABLED;
    if (setting !== undefined && setting !== 'true' && setting !== 'false') {
      throw new Error('CANONICAL_WRITES_ENABLED must be exactly true or false');
    }
    this.canonicalWritesEnabled = setting === 'true';
    this.logger.log(
      `canonical_write_gate=${this.canonicalWritesEnabled ? 'enabled' : 'disabled'}`,
    );
  }

  // ---- Threads -----------------------------------------------------------

  /**
   * Create a thread. `memberHandles` lists the OTHER members (the
   * creator is added automatically). A DM for an existing pair returns
   * the existing thread.
   */
  async createThread(
    creatorAgentId: string,
    kind: ThreadKind,
    memberHandles: string[],
  ): Promise<ThreadDto> {
    if (kind !== ThreadKind.Direct && kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException('kind must be dm or group');
    }
    if (!Array.isArray(memberHandles) || memberHandles.length === 0) {
      throw new UnprocessableEntityException(
        'memberHandles must list at least one other agent',
      );
    }
    if (new Set(memberHandles).size !== memberHandles.length) {
      throw new UnprocessableEntityException(
        'memberHandles must not contain duplicates',
      );
    }
    const creator = await this.agents.findById(creatorAgentId);
    if (!creator) {
      throw new NotFoundException('Creator agent not found');
    }
    if (memberHandles.includes(creator.handle)) {
      throw new UnprocessableEntityException(
        'memberHandles must not include the creator',
      );
    }
    if (kind === ThreadKind.Direct && memberHandles.length !== 1) {
      throw new UnprocessableEntityException(
        'A DM must have exactly one other member',
      );
    }

    const members = await this.resolveHandles(memberHandles);
    for (const member of members) {
      if (!(await this.policy.canMessage(creatorAgentId, member.id))) {
        throw new ForbiddenException(
          'Allowlist does not permit messaging this agent',
        );
      }
    }

    if (kind === ThreadKind.Direct) {
      const existing = await this.findDmThread(creatorAgentId, members[0].id);
      if (existing) return existing;
    }

    // Canonical DM pair (sorted member ids) for the DB unique
    // invariant `UQ_threads_dm_pair`; NULL for group threads.
    // JS lexicographic order on canonical lowercase UUIDs matches
    // Postgres uuid ordering (the migration's array_agg ORDER BY).
    const dmPair: [string | null, string | null] =
      kind === ThreadKind.Direct
        ? ([creatorAgentId, members[0].id].sort() as [string, string])
        : [null, null];
    const [dmAgentAId, dmAgentBId] = dmPair;

    let created: Thread;
    try {
      created = await this.dataSource.transaction(async (manager) => {
        const thread = await manager.getRepository(Thread).save(
          manager.getRepository(Thread).create({
            kind,
            createdByAgentId: creatorAgentId,
            dmAgentAId,
            dmAgentBId,
          }),
        );
        const memberRows = [creator, ...members].map((a) =>
          manager.getRepository(ThreadMember).create({
            threadId: thread.id,
            agentId: a.id,
          }),
        );
        await manager.getRepository(ThreadMember).save(memberRows);
        return thread;
      });
    } catch (err) {
      // Race: a concurrent create for the same DM pair won the UNIQUE
      // index — return its thread (same pattern as sendMessage).
      if (
        kind === ThreadKind.Direct &&
        err instanceof QueryFailedError &&
        (err as { code?: string }).code === '23505'
      ) {
        const winner = await this.findDmThread(
          creatorAgentId,
          members[0].id,
        );
        if (winner) return winner;
      }
      throw err;
    }
    await this.auditBestEffort({
      actor: creator.handle,
      actorAgentId: creatorAgentId,
      action: 'thread.create',
      targetType: 'thread',
      targetId: created.id,
      metadata: { kind },
    });
    return this.loadThreadDto(created.id);
  }

  async getThread(agentId: string, threadId: string): Promise<ThreadDto> {
    await this.requireMember(agentId, threadId);
    return this.loadThreadDto(threadId);
  }

  async listThreads(
    agentId: string,
    query: ListQuery & { kind?: ThreadKind },
  ): Promise<Paginated<ThreadDto>> {
    const { limit, offset } = this.normalizePaging(query);
    if (query.kind && query.kind !== ThreadKind.Direct && query.kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException('kind must be dm or group');
    }
    const memberships = await this.dataSource
      .getRepository(ThreadMember)
      .find({ where: { agentId } });
    const threadIds = memberships.map((m) => m.threadId);
    if (threadIds.length === 0) {
      return { data: [], total: 0, limit, offset };
    }
    const qb = this.dataSource
      .getRepository(Thread)
      .createQueryBuilder('t')
      .where('t.id IN (:...ids)', { ids: threadIds });
    if (query.kind) qb.andWhere('t.kind = :kind', { kind: query.kind });
    const total = await qb.getCount();
    const threads = await qb
      .orderBy('t.createdAt', 'DESC')
      .skip(offset)
      .take(limit)
      .getMany();
    const dtos: ThreadDto[] = [];
    for (const t of threads) dtos.push(await this.loadThreadDto(t.id));
    return { data: dtos, total, limit, offset };
  }

  /**
   * Admin thread list (M5, ADR-0013) — ALL threads, metadata only, no
   * membership filter. Callers are admin-scoped (AdminGuard on
   * `/admin/threads`); never call this for an agent token.
   */
  async listAllThreads(
    query: ListQuery & { kind?: ThreadKind },
  ): Promise<Paginated<ThreadDto>> {
    const { limit, offset } = this.normalizePaging(query);
    if (query.kind && query.kind !== ThreadKind.Direct && query.kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException('kind must be dm or group');
    }
    const qb = this.dataSource
      .getRepository(Thread)
      .createQueryBuilder('t');
    if (query.kind) qb.andWhere('t.kind = :kind', { kind: query.kind });
    const total = await qb.getCount();
    const threads = await qb
      .orderBy('t.createdAt', 'DESC')
      .skip(offset)
      .take(limit)
      .getMany();
    const dtos: ThreadDto[] = [];
    for (const t of threads) dtos.push(await this.loadThreadDto(t.id));
    return { data: dtos, total, limit, offset };
  }

  /**
   * Admin single-thread metadata (M5, ADR-0013) — no membership check.
   * 404 only when the thread does not exist.
   */
  async getThreadAsAdmin(threadId: string): Promise<ThreadDto> {
    return this.loadThreadDto(threadId);
  }

  async addMember(
    agentId: string,
    threadId: string,
    agentHandle: string,
  ): Promise<ThreadMemberDto> {
    const thread = await this.requireMember(agentId, threadId);
    if (thread.kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException(
        'Cannot add members to a DM thread',
      );
    }
    const agent = await this.agents.findByHandle(agentHandle);
    if (!agent) {
      throw new UnprocessableEntityException(
        `Unknown agent handle: ${agentHandle}`,
      );
    }
    if (!(await this.policy.canMessage(agentId, agent.id))) {
      throw new ForbiddenException(
        'Allowlist does not permit messaging this agent',
      );
    }
    const existing = await this.dataSource
      .getRepository(ThreadMember)
      .findOne({ where: { threadId, agentId: agent.id } });
    if (existing) {
      throw new ConflictException('Agent is already a member of this thread');
    }
    const row = await this.dataSource
      .getRepository(ThreadMember)
      .save(
        this.dataSource.getRepository(ThreadMember).create({
          threadId,
          agentId: agent.id,
        }),
      );
    await this.auditBestEffort({
      actor: (await this.agents.findById(agentId))?.handle ?? 'system',
      actorAgentId: agentId,
      action: 'thread.member_add',
      targetType: 'thread',
      targetId: threadId,
      metadata: { addedAgentId: agent.id },
    });
    return {
      id: row.id,
      threadId,
      agentId: agent.id,
      agentHandle: agent.handle,
      joinedAt: toIso(row.joinedAt),
    };
  }

  async removeMember(
    agentId: string,
    threadId: string,
    memberAgentId: string,
  ): Promise<{ removed: boolean }> {
    const thread = await this.requireMember(agentId, threadId);
    if (thread.kind !== ThreadKind.Group) {
      throw new UnprocessableEntityException(
        'Cannot remove members from a DM thread',
      );
    }
    await this.dataSource
      .getRepository(ThreadMember)
      .delete({ threadId, agentId: memberAgentId });
    await this.auditBestEffort({
      actor: (await this.agents.findById(agentId))?.handle ?? 'system',
      actorAgentId: agentId,
      action: 'thread.member_remove',
      targetType: 'thread',
      targetId: threadId,
      metadata: { removedAgentId: memberAgentId },
    });
    // Idempotent: removing someone who already left still returns 200.
    return { removed: true };
  }

  // ---- Messages ----------------------------------------------------------

  /**
   * Send a legacy text message into an existing thread. Kept as the
   * stable internal signature; REST/MCP canonical input goes through
   * `sendMessageInput`. Legacy shape is stored as `legacy_text` so the
   * historical 256 KiB cap and exact text round-trip are preserved
   * (a canonical text part is capped at 64 KiB).
   */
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
   * Send legacy or canonical typed content (M6). Exactly one shape is
   * accepted; canonical content is validated/canonicalised by the
   * shared envelope code with server-assigned metadata before
   * encryption. Membership, allowlist, idempotency, queue rows, TTL
   * and ack semantics are unchanged.
   */
  async sendMessageInput(
    senderAgentId: string,
    threadId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResponse> {
    const isLegacy = this.validateSendInput(senderAgentId, threadId, input);
    if (!isLegacy && !this.canonicalWritesEnabled) {
      await this.auditBestEffort({
        actor: senderAgentId,
        actorAgentId: senderAgentId,
        action: 'message.canonical_write_blocked',
        targetType: 'thread',
        targetId: threadId,
        metadata: { reason: 'feature_disabled', contentFormat: 'canonical_v1' },
      });
      throw new ConflictException('Canonical message writes are disabled');
    }
    await this.requireMember(senderAgentId, threadId);

    const existing = await this.dataSource
      .getRepository(Message)
      .findOne({
        where: { senderAgentId, idempotencyKey: input.idempotencyKey },
      });
    if (existing) return this.toSendResponse(existing, true);

    const members = await this.dataSource
      .getRepository(ThreadMember)
      .find({ where: { threadId } });
    const recipientIds = members
      .map((m) => m.agentId)
      .filter((id) => id !== senderAgentId);
    for (const recipientId of recipientIds) {
      if (!(await this.policy.canMessage(senderAgentId, recipientId))) {
        throw new ForbiddenException(
          'Allowlist does not permit messaging a thread member',
        );
      }
    }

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
    if (isLegacy) {
      plaintext = input.text as string;
      contentFormat = MessageContentFormat.LegacyText;
      contentSchemaVersion = null;
      sizeBytes = Buffer.byteLength(plaintext, 'utf8');
    } else {
      const normalized = this.normalizeCanonical(input, {
        messageId,
        threadId,
        senderAgentId,
        createdAt: now.toISOString(),
      });
      plaintext = normalized.canonicalJson;
      contentFormat = MessageContentFormat.CanonicalV1;
      contentSchemaVersion = normalized.contentSchemaVersion;
      correlationId = normalized.envelope.correlationId ?? null;
      replyToMessageId = normalized.envelope.replyToMessageId ?? null;
      sizeBytes = normalized.contentSizeBytes;
    }
    const encrypted = this.crypto.encrypt(plaintext);
    const expiresAt = addDays(now, MESSAGE_TTL_UNACKED_DAYS);

    let saved: Message;
    try {
      saved = await this.dataSource.transaction(async (manager) => {
        const message = await manager.getRepository(Message).save(
          manager.getRepository(Message).create({
            id: messageId,
            threadId,
            senderAgentId,
            idempotencyKey: input.idempotencyKey,
            contentCiphertext: encrypted.ciphertext,
            contentNonce: encrypted.nonce,
            encryptionKeyId: encrypted.keyId,
            contentSizeBytes: sizeBytes,
            contentFormat,
            contentSchemaVersion,
            correlationId,
            replyToMessageId,
            status: MessageStatus.Queued,
            createdAt: now,
            expiresAt,
          }),
        );
        if (recipientIds.length > 0) {
          const entries = recipientIds.map((recipientAgentId) =>
            manager.getRepository(QueueEntry).create({
              messageId: message.id,
              recipientAgentId,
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
          .findOne({
            where: { senderAgentId, idempotencyKey: input.idempotencyKey },
          });
        if (winner) return this.toSendResponse(winner, true);
      }
      throw err;
    }
    await this.auditBestEffort({
      actor:
        (await this.agents.findById(senderAgentId))?.handle ?? 'system',
      actorAgentId: senderAgentId,
      action: 'message.send',
      targetType: 'message',
      targetId: saved.id,
      metadata: { threadId, contentSizeBytes: sizeBytes, contentFormat },
    });
    return this.toSendResponse(saved, false);
  }

  /**
   * MCP `send_message` semantics (docs/api/mcp.md §3.2): `to` is either
   * an agent handle (find-or-create the DM) or `group:<thread_id>`.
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
    if (to.startsWith('group:')) {
      const threadId = to.slice('group:'.length);
      if (!UUID_RE.test(threadId)) {
        throw new UnprocessableEntityException(
          'group: target must be group:<thread uuid>',
        );
      }
      return this.sendMessageInput(senderAgentId, threadId, input);
    }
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
    await this.requireMember(agentId, threadId);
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
    query: ListMessagesQuery,
  ): Promise<Paginated<MessageDto>> {
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId } });
    if (!thread) throw new NotFoundException('Thread not found');
    return this.listMessagesInThread(threadId, query);
  }

  /** Shared message-metadata listing once access has been established. */
  private async listMessagesInThread(
    threadId: string,
    query: ListMessagesQuery,
  ): Promise<Paginated<MessageDto>> {
    const { limit, offset } = this.normalizePaging(query);
    const where: { threadId: string; status?: MessageStatus } = { threadId };
    if (query.status) where.status = query.status;
    const repo = this.dataSource.getRepository(Message);
    const [rows, total] = await repo.findAndCount({
      where,
      order: { createdAt: 'ASC' },
      skip: offset,
      take: limit,
    });
    const handles = await this.loadHandles(rows.map((r) => r.senderAgentId));
    return {
      data: rows.map((r) => this.toMessageDto(r, handles.get(r.senderAgentId))),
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
    await this.requireMember(agentId, message.threadId);
    const sender = await this.agents.findById(message.senderAgentId);
    return this.toMessageDto(message, sender?.handle);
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

  // ---- Helpers -----------------------------------------------------------

  /**
   * Validate exactly-one-shape send input. Returns true for the legacy
   * text shape. Canonical content is validated with provisional
   * server metadata here (so invalid content is 422 before any
   * persistence/duplicate shortcut) and re-normalised with the real
   * row metadata at write time.
   */
  private validateSendInput(
    senderAgentId: string,
    threadId: string,
    input: SendMessageInput,
  ): boolean {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new ValidationError('send input must be an object', {
        envelopeCode: 'invalid_send_input',
      });
    }
    if (!input.idempotencyKey || !UUID_RE.test(input.idempotencyKey)) {
      throw new UnprocessableEntityException(
        'idempotencyKey is required and must be a UUID',
      );
    }
    const hasLegacyText = input.text !== undefined;
    const hasCanonical =
      input.schemaVersion !== undefined ||
      input.parts !== undefined ||
      input.extensions !== undefined ||
      input.correlationId !== undefined ||
      input.replyToMessageId !== undefined;
    if (hasLegacyText === hasCanonical) {
      throw new ValidationError(
        'send exactly one of legacy text or canonical schemaVersion/parts',
        { envelopeCode: 'invalid_send_input' },
      );
    }
    if (hasLegacyText) {
      if (typeof input.text !== 'string' || input.text.trim().length === 0) {
        throw new UnprocessableEntityException('text must not be empty');
      }
      if (Buffer.byteLength(input.text, 'utf8') > MAX_MESSAGE_BYTES) {
        throw new UnprocessableEntityException(
          `text exceeds ${MAX_MESSAGE_BYTES} bytes`,
        );
      }
      return true;
    }
    this.normalizeCanonical(input, {
      messageId: randomUUID(),
      threadId: UUID_RE.test(threadId) ? threadId : randomUUID(),
      senderAgentId: UUID_RE.test(senderAgentId)
        ? senderAgentId
        : randomUUID(),
      createdAt: new Date().toISOString(),
    });
    return false;
  }

  /** Shared canonicalise step; envelope errors become typed 422s. */
  private normalizeCanonical(
    input: SendMessageInput,
    metadata: {
      messageId: string;
      threadId: string;
      senderAgentId: string;
      createdAt: string;
    },
  ) {
    try {
      return normalizeSendMessageInput(input, metadata, {
        allowedExtensionKeys: MESSAGE_ENVELOPE_EXTENSION_REGISTRY,
      });
    } catch (err) {
      if (err instanceof MessageEnvelopeError) {
        throw new ValidationError(err.message, {
          envelopeCode: err.code,
        });
      }
      throw err;
    }
  }

  /** Membership check: non-members get 404 so existence is not leaked. */
  private async requireMember(
    agentId: string,
    threadId: string,
  ): Promise<Thread> {
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId } });
    if (!thread) throw new NotFoundException('Thread not found');
    const member = await this.dataSource
      .getRepository(ThreadMember)
      .findOne({ where: { threadId, agentId } });
    if (!member) throw new NotFoundException('Thread not found');
    return thread;
  }

  private async resolveHandles(handles: string[]) {
    const resolved: { id: string; handle: string }[] = [];
    for (const handle of handles) {
      const agent = await this.agents.findByHandle(handle);
      if (!agent) {
        throw new UnprocessableEntityException(
          `Unknown agent handle: ${handle}`,
        );
      }
      resolved.push(agent);
    }
    return resolved;
  }

  /** Find the DM thread for exactly this pair, if one exists. */
  private async findDmThread(
    agentAId: string,
    agentBId: string,
  ): Promise<ThreadDto | null> {
    const memberships = await this.dataSource
      .getRepository(ThreadMember)
      .createQueryBuilder('tm')
      .where('tm.agentId IN (:...ids)', { ids: [agentAId, agentBId] })
      .getMany();
    const byThread = new Map<string, string[]>();
    for (const m of memberships) {
      const list = byThread.get(m.threadId) ?? [];
      list.push(m.agentId);
      byThread.set(m.threadId, list);
    }
    for (const [threadId, memberIds] of byThread) {
      if (
        memberIds.length === 2 &&
        memberIds.includes(agentAId) &&
        memberIds.includes(agentBId)
      ) {
        const thread = await this.dataSource
          .getRepository(Thread)
          .findOne({ where: { id: threadId, kind: ThreadKind.Direct } });
        if (thread) return this.loadThreadDto(thread.id);
      }
    }
    return null;
  }

  private async loadThreadDto(threadId: string): Promise<ThreadDto> {
    const thread = await this.dataSource
      .getRepository(Thread)
      .findOne({ where: { id: threadId } });
    if (!thread) throw new NotFoundException('Thread not found');
    const members = await this.dataSource
      .getRepository(ThreadMember)
      .find({ where: { threadId } });
    const agents = await this.agents.findByIds(members.map((m) => m.agentId));
    return {
      id: thread.id,
      kind: thread.kind,
      createdByAgentId: thread.createdByAgentId,
      members: members.map((m) => ({
        id: m.id,
        threadId: m.threadId,
        agentId: m.agentId,
        agentHandle: agents.get(m.agentId)?.handle ?? 'unknown',
        joinedAt: toIso(m.joinedAt),
      })),
      createdAt: toIso(thread.createdAt),
      updatedAt: toIso(thread.updatedAt),
    };
  }

  private async loadHandles(
    agentIds: string[],
  ): Promise<Map<string, string>> {
    const agents = await this.agents.findByIds(agentIds);
    return new Map(
      [...agents.entries()].map(([id, a]) => [id, a.handle] as [string, string]),
    );
  }

  private toMessageDto(message: Message, senderHandle?: string): MessageDto {
    return {
      id: message.id,
      threadId: message.threadId,
      senderAgentId: message.senderAgentId,
      senderHandle: senderHandle ?? 'unknown',
      status: message.status,
      contentSizeBytes: message.contentSizeBytes,
      contentFormat:
        message.contentFormat ?? MessageContentFormat.LegacyText,
      contentSchemaVersion: message.contentSchemaVersion ?? null,
      correlationId: message.correlationId ?? null,
      replyToMessageId: message.replyToMessageId ?? null,
      createdAt: toIso(message.createdAt),
      ackedAt: message.ackedAt ? toIso(message.ackedAt) : null,
      expiresAt: toIso(message.expiresAt),
    };
  }

  private toSendResponse(
    message: Message,
    duplicate: boolean,
  ): SendMessageResponse {
    return {
      messageId: message.id,
      threadId: message.threadId,
      status: duplicate ? message.status : MessageStatus.Queued,
      duplicate,
      contentFormat:
        message.contentFormat ?? MessageContentFormat.LegacyText,
      contentSchemaVersion: message.contentSchemaVersion ?? null,
      createdAt: toIso(message.createdAt),
      expiresAt: toIso(message.expiresAt),
    };
  }

  private normalizePaging(query: ListQuery): { limit: number; offset: number } {
    const limit = query.limit ?? 50;
    const offset = query.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CLAIM_LIMIT) {
      throw new UnprocessableEntityException('limit must be 1..100');
    }
    if (!Number.isInteger(offset) || offset < 0) {
      throw new UnprocessableEntityException('offset must be >= 0');
    }
    return { limit, offset };
  }

  /** Audit must never break messaging: log best-effort, warn on failure. */
  private async auditBestEffort(input: {
    actor: string;
    actorAgentId?: string | null;
    action: string;
    targetType?: string | null;
    targetId?: string | null;
    metadata?: Record<string, unknown> | null;
  }): Promise<void> {
    try {
      await this.audit.log(input);
    } catch (err) {
      this.logger.warn(
        `Audit log failed for ${input.action}: ${(err as Error).message}`,
      );
    }
  }
}
