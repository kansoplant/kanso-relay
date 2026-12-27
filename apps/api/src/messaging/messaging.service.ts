import { Inject, Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { SendMessageInput } from '@kanso-relay/shared';
import { CryptoService } from '../crypto/crypto.service';
import { Message } from '../database/entities/message.entity';
import { ThreadKind } from '../database/entities/thread.entity';
import {
  AGENT_RESOLVER,
  AUDIT_LOGGER,
  IAuditLogger,
  IAgentResolver,
  IPolicyChecker,
  POLICY_CHECKER,
} from '../ports/policy-audit.port';
import { readCanonicalWritesEnabled } from './canonical-write-gate';
import { MessageOperations } from './message-operations';
import { DispositionOperations } from './disposition-operations';
import {
  ListMessagesQuery,
  ListQuery,
  MessageDispositionDto,
  MessageDto,
  Paginated,
  SendMessageResponse,
  ThreadDto,
  ThreadDtoOptions,
  ThreadMemberDto,
} from './messaging.types';
import { ThreadLookup } from './thread-lookup';
import { ThreadOperations } from './thread-operations';
import { CreateHumanThreadInput, HumanCreator, HumanThreadOperations } from './human-thread-operations';

export type {
  ListMessagesQuery,
  ListQuery,
  MessageDispositionDto,
  MessageDto,
  Paginated,
  SendMessageResponse,
  ThreadDto,
  ThreadMemberDto,
} from './messaging.types';

/**
 * MessagingService — threads and messages (service layer only, no HTTP).
 * Owns `threads`, `thread_members` and `messages`; queue entries are
 * created in the same transaction as a send. Delivery is at-least-once
 * with idempotent processing, never exactly-once. Admin listing is
 * metadata-only; content is available only to recipients via claim/inbox.
 */
@Injectable()
export class MessagingService {
  private readonly logger = new Logger(MessagingService.name);
  private readonly threads: ThreadOperations;
  private readonly messages: MessageOperations;
  private readonly dispositions: DispositionOperations;
  private readonly humanThreads: HumanThreadOperations;

  constructor(
    dataSource: DataSource,
    crypto: CryptoService,
    @Inject(POLICY_CHECKER) policy: IPolicyChecker,
    @Inject(AGENT_RESOLVER) agents: IAgentResolver,
    @Inject(AUDIT_LOGGER) audit: IAuditLogger,
  ) {
    const lookup = new ThreadLookup(dataSource, agents);
    this.threads = new ThreadOperations(
      dataSource,
      policy,
      agents,
      audit,
      this.logger,
      lookup,
    );
    this.messages = new MessageOperations(
      dataSource,
      crypto,
      policy,
      agents,
      audit,
      this.logger,
      lookup,
      readCanonicalWritesEnabled(this.logger),
      (creatorAgentId, kind, memberHandles) =>
        this.threads.createThread(creatorAgentId, kind, memberHandles),
    );
    this.dispositions = new DispositionOperations(dataSource, agents);
    this.humanThreads = new HumanThreadOperations(dataSource, agents, audit, this.logger, lookup);
  }

  createThread(
    creatorAgentId: string,
    kind: ThreadKind,
    memberHandles: string[],
  ): Promise<ThreadDto> {
    return this.threads.createThread(creatorAgentId, kind, memberHandles);
  }

  getThread(
    agentId: string,
    threadId: string,
    options: ThreadDtoOptions = {},
  ): Promise<ThreadDto> {
    return this.threads.getThread(agentId, threadId, options);
  }

  /** Granted-viewer read; caller must have verified the Monitor grant. */
  getGrantedThread(threadId: string): Promise<ThreadDto> {
    return this.threads.getGrantedThread(threadId);
  }

  listThreads(
    agentId: string,
    query: ListQuery & { kind?: ThreadKind },
    options: ThreadDtoOptions = {},
  ): Promise<Paginated<ThreadDto>> {
    return this.threads.listThreads(agentId, query, options);
  }

  listAllThreads(
    query: ListQuery & { kind?: ThreadKind; tenantId: string },
  ): Promise<Paginated<ThreadDto>> {
    return this.threads.listAllThreads(query);
  }

  getThreadAsAdmin(threadId: string, tenantId: string): Promise<ThreadDto> {
    return this.threads.getThreadAsAdmin(threadId, tenantId);
  }

  addMember(
    agentId: string,
    threadId: string,
    agentHandle: string,
  ): Promise<ThreadMemberDto> {
    return this.threads.addMember(agentId, threadId, agentHandle);
  }

  removeMember(
    agentId: string,
    threadId: string,
    memberAgentId: string,
  ): Promise<{ removed: boolean }> {
    return this.threads.removeMember(agentId, threadId, memberAgentId);
  }

  sendMessage(
    senderAgentId: string,
    threadId: string,
    text: string,
    idempotencyKey: string,
  ): Promise<SendMessageResponse> {
    return this.messages.sendMessage(
      senderAgentId,
      threadId,
      text,
      idempotencyKey,
    );
  }

  sendMessageInput(
    senderAgentId: string,
    threadId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResponse> {
    return this.messages.sendMessageInput(senderAgentId, threadId, input);
  }

  createHumanThread(
    creator: HumanCreator,
    input: CreateHumanThreadInput,
  ): Promise<ThreadDto> {
    return this.humanThreads.createThread(creator, input);
  }

  listHumanThreads(
    creator: HumanCreator,
    query: ListQuery & { kind?: ThreadKind },
  ): Promise<Paginated<ThreadDto>> {
    return this.humanThreads.listThreads(creator, query);
  }

  sendHumanMessageInput(
    creator: HumanCreator,
    threadId: string,
    input: SendMessageInput,
  ): Promise<SendMessageResponse> {
    return this.messages.sendHumanMessageInput(creator, threadId, input);
  }

  sendToRecipient(
    senderAgentId: string,
    to: string,
    text: string,
    idempotencyKey: string,
  ): Promise<SendMessageResponse> {
    return this.messages.sendToRecipient(senderAgentId, to, text, idempotencyKey);
  }

  sendToRecipientInput(
    senderAgentId: string,
    to: string,
    input: SendMessageInput,
  ): Promise<SendMessageResponse> {
    return this.messages.sendToRecipientInput(senderAgentId, to, input);
  }

  listMessages(
    agentId: string,
    threadId: string,
    query: ListMessagesQuery,
  ): Promise<Paginated<MessageDto>> {
    return this.messages.listMessages(agentId, threadId, query);
  }

  listMessagesAsAdmin(
    threadId: string,
    query: ListMessagesQuery & { tenantId: string },
  ): Promise<Paginated<MessageDto>> {
    return this.messages.listMessagesAsAdmin(threadId, query);
  }

  getMessage(agentId: string, messageId: string): Promise<MessageDto> {
    return this.messages.getMessage(agentId, messageId);
  }

  reportDisposition(
    recipientAgentId: string,
    messageId: string,
    disposition: string,
    reasonCode: string,
  ): Promise<MessageDispositionDto> {
    return this.dispositions.report(
      recipientAgentId,
      messageId,
      disposition,
      reasonCode,
    );
  }

  decryptMessageContent(message: Message): string {
    return this.messages.decryptMessageContent(message);
  }
}
