/**
 * PolicyService — allowlist: ai được phép nhắn cho ai (ADR-0009).
 *
 * Contract: rest.md §2, §5.5; specification §3.2 FR-A3; mcp.md §3.6
 * (`list_peers` chỉ trả agent nằm trong allowlist của caller).
 *
 * Ngữ nghĩa mặc định (quyết định M2, xem ADR-0009):
 * - Sender chưa có dòng allowlist nào -> được phép nhắn mọi agent
 *   ACTIVE (mặc định mở, bootstrap-friendly).
 * - Khi admin đã ghi ít nhất một dòng cho sender -> chỉ recipient có
 *   trong danh sách mới được phép (danh sách khép kín).
 * - Recipient bị suspend -> không được phép, bất kể allowlist.
 * - Không tự nhắn cho chính mình.
 *
 * `canMessage()` là điểm kiểm tra duy nhất khi gửi tin — Worker B
 * (messaging) và Worker C (REST/MCP controllers) gọi nó, không tự đọc
 * bảng `allowlist_entries`. Mọi thay đổi allowlist ghi audit
 * (`allowlist.add` / `allowlist.remove`, metadata only).
 */
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository, type EntityManager } from 'typeorm';
import { Agent, AgentStatus } from '../database/entities/agent.entity';
import { AllowlistEntry } from '../database/entities/allowlist-entry.entity';
import { AuditService } from '../audit/audit.service';
import {
  DuplicateError,
  NotFoundError,
  ValidationError,
} from '../common/errors';
import {
  normalizePagination,
  paginate,
  type PaginatedResult,
} from '../common/pagination';

export interface AllowlistEntryDto {
  id: string;
  senderAgentId: string;
  senderHandle: string;
  recipientAgentId: string;
  recipientHandle: string;
  createdAt: string;
}

export interface AgentSummaryDto {
  id: string;
  handle: string;
  displayName: string | null;
  title: string | null;
  status: AgentStatus;
  createdAt: string;
  updatedAt: string;
}

function toAllowlistEntryDto(
  entry: AllowlistEntry,
  senderHandle: string,
  recipientHandle: string,
): AllowlistEntryDto {
  return {
    id: entry.id,
    senderAgentId: entry.senderAgentId,
    senderHandle,
    recipientAgentId: entry.recipientAgentId,
    recipientHandle,
    createdAt: entry.createdAt.toISOString(),
  };
}

function toAgentSummaryDto(agent: Agent): AgentSummaryDto {
  return {
    id: agent.id,
    handle: agent.handle,
    displayName: agent.displayName,
    title: agent.title ?? null,
    status: agent.status,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
  };
}

@Injectable()
export class PolicyService {
  constructor(
    @InjectRepository(AllowlistEntry)
    private readonly allowlist: Repository<AllowlistEntry>,
    @InjectRepository(Agent)
    private readonly agents: Repository<Agent>,
    private readonly audit: AuditService,
  ) {}

  /**
   * Sender có được phép nhắn cho recipient không?
   * - false khi sender == recipient, khi recipient không tồn tại hoặc
   *   bị suspend.
   * - true khi sender chưa có dòng allowlist nào (mặc định mở).
   * - Ngược lại, true chỉ khi recipient nằm trong danh sách của sender.
   */
  async canMessage(senderId: string, recipientId: string): Promise<boolean> {
    if (senderId === recipientId) {
      return false;
    }
    const recipient = await this.agents.findOne({ where: { id: recipientId } });
    const sender = await this.agents.findOne({ where: { id: senderId } });
    if (!recipient || !sender || recipient.tenantId !== sender.tenantId || recipient.status !== AgentStatus.Active) {
      return false;
    }
    const rows = await this.allowlist.find({ where: { senderAgentId: senderId, tenantId: sender.tenantId } });
    if (rows.length === 0) {
      return true;
    }
    return rows.some((row) => row.recipientAgentId === recipientId);
  }

  /**
   * Các agent mà sender được phép nhắn (dùng cho MCP `list_peers`):
   * mọi agent active (trừ chính sender) khi chưa có dòng allowlist;
   * ngược lại chỉ những recipient trong danh sách và còn active.
   */
  async listAllowedRecipients(
    senderId: string,
    query: { limit?: unknown; offset?: unknown },
  ): Promise<PaginatedResult<AgentSummaryDto>> {
    const { limit, offset } = normalizePagination(query);
    const sender = await this.agents.findOne({ where: { id: senderId } });
    const rows = await this.allowlist.find({ where: { senderAgentId: senderId, ...(sender ? { tenantId: sender.tenantId } : {}) } });
    const allActive = await this.agents.find({
      where: { status: AgentStatus.Active, ...(sender ? { tenantId: sender.tenantId } : {}) },
      order: { handle: 'ASC' },
    });
    const allowed =
      rows.length === 0
        ? allActive.filter((a) => a.id !== senderId)
        : allActive.filter(
            (a) =>
              a.id !== senderId &&
              rows.some((row) => row.recipientAgentId === a.id),
          );
    const total = allowed.length;
    const page = allowed.slice(offset, offset + limit);
    return paginate(page.map(toAgentSummaryDto), total, { limit, offset });
  }

  /** Thêm một recipient vào allowlist của sender (admin). */
  async addAllowlistEntry(
    senderId: string,
    recipientId: string,
    actor: string,
    actorAgentId: string | null | undefined,
    tenantId: string,
  ): Promise<AllowlistEntryDto> {
    if (senderId === recipientId) {
      throw new ValidationError('An agent cannot allowlist itself', {
        field: 'recipientAgentId',
      });
    }
    const [sender, recipient] = await Promise.all([
      this.agents.findOne({ where: { id: senderId, tenantId } }),
      this.agents.findOne({ where: { id: recipientId, tenantId } }),
    ]);
    if (!sender) {
      throw new NotFoundError('Sender agent not found', { agentId: senderId });
    }
    if (!recipient) {
      throw new NotFoundError('Recipient agent not found', { agentId: recipientId });
    }
    const row = this.allowlist.create({
      tenantId,
      senderAgentId: sender.id,
      recipientAgentId: recipient.id,
      createdByAgentId: actorAgentId ?? null,
    });
    let saved: AllowlistEntry;
    try {
      saved = await this.allowlist.save(row);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new DuplicateError('Allowlist entry already exists', {
          senderAgentId: sender.id,
          recipientAgentId: recipient.id,
        });
      }
      throw err;
    }
    await this.audit.record({
      actor,
      actorAgentId: actorAgentId ?? null,
      action: 'allowlist.add',
      targetType: 'allowlist',
      targetId: saved.id,
      metadata: {
        senderAgentId: sender.id,
        senderHandle: sender.handle,
        recipientAgentId: recipient.id,
        recipientHandle: recipient.handle,
      },
      tenantId,
    });
    return toAllowlistEntryDto(saved, sender.handle, recipient.handle);
  }

  /**
   * Xóa một recipient khỏi allowlist của sender (admin).
   * Idempotent: xóa dòng không tồn tại vẫn trả `{ removed: false }`, 200.
   */
  async removeAllowlistEntry(
    senderId: string,
    recipientId: string,
    actor: string,
    actorAgentId: string | null | undefined,
    tenantId: string,
  ): Promise<{ removed: boolean }> {
    const existing = await this.allowlist.findOne({
      where: { senderAgentId: senderId, recipientAgentId: recipientId, tenantId },
    });
    if (!existing) {
      return { removed: false };
    }
    const [sender, recipient] = await Promise.all([
      this.agents.findOne({ where: { id: senderId, tenantId } }),
      this.agents.findOne({ where: { id: recipientId, tenantId } }),
    ]);
    await this.allowlist.remove(existing);
    await this.audit.record({
      actor,
      actorAgentId: actorAgentId ?? null,
      action: 'allowlist.remove',
      targetType: 'allowlist',
      targetId: existing.id,
      metadata: {
        senderAgentId: senderId,
        senderHandle: sender?.handle ?? null,
        recipientAgentId: recipientId,
        recipientHandle: recipient?.handle ?? null,
      },
      tenantId,
    });
    return { removed: true };
  }

  /** Liệt kê các dòng allowlist (toàn hệ khi không lọc theo sender). */
  async listAllowlist(
    senderId: string | undefined,
    query: { limit?: unknown; offset?: unknown; tenantId: string },
  ): Promise<PaginatedResult<AllowlistEntryDto>> {
    const { limit, offset } = normalizePagination(query);
    const [rows, total] = await this.allowlist.findAndCount({
      where: senderId !== undefined ? { senderAgentId: senderId, tenantId: query.tenantId } : { tenantId: query.tenantId },
      relations: { sender: true, recipient: true },
      order: { createdAt: 'ASC' },
      take: limit,
      skip: offset,
    });
    return paginate(
      rows.map((row) =>
        toAllowlistEntryDto(row, row.sender.handle, row.recipient.handle),
      ),
      total,
      { limit, offset },
    );
  }

  /**
   * Transaction-scoped writes for Settings S3a (identity module):
   * the caller owns the transaction, the actor-membership lock
   * and the audit-first row; allowlist writes stay with the
   * table owner (ARCHITECTURE.md §4, no cross-module writes).
   * `createdByAgentId` stays null — a human Owner is not an
   * agent; the audit actor `human:<userId>` is the record.
   */
  async insertAllowlistTx(
    manager: EntityManager,
    input: {
      id: string; tenantId: string;
      senderAgentId: string; recipientAgentId: string;
    },
  ): Promise<AllowlistEntry> {
    const entries = manager.getRepository(AllowlistEntry);
    return entries.save(entries.create({
      ...input, createdByAgentId: null,
    }));
  }

  async deleteAllowlistTx(
    manager: EntityManager, entry: AllowlistEntry,
  ): Promise<void> {
    await manager.getRepository(AllowlistEntry).remove(entry);
  }
}

function isUniqueViolation(err: unknown): boolean {
  return (
    err instanceof QueryFailedError &&
    typeof (err as { driverError?: { code?: string } }).driverError?.code === 'string' &&
    (err as { driverError: { code: string } }).driverError.code === '23505'
  );
}
