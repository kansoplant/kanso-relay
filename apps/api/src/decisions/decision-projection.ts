import { DataSource, In } from 'typeorm';
import {
  decisionPartsOf,
  type DecisionRequestData,
  type MessageDecisionDto,
  type MessagePart,
} from '@kanso-relay/shared';
import { CryptoService } from '../crypto/crypto.service';
import { DecisionCard } from '../database/entities/decision-card.entity';
import { Message } from '../database/entities/message.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import { projectStoredMessageContent } from '../messaging/message-content';
import type { DecisionPrincipal } from './decision-access';

/**
 * Timeline/read projection of decision state onto the message DTO.
 *
 * Callers must already have authorised the viewer for the thread
 * (member, grant, owner-default or recipient); this helper only
 * computes the per-viewer `can_resolve` hint and the effective
 * status. The resolve endpoint rechecks everything in its
 * transaction — a stale hint can never authorise a decision.
 * Selected option/resolver are read from the encrypted response
 * message; the state table holds no content to leak.
 */
export class DecisionProjection {
  constructor(
    private readonly dataSource: DataSource,
    private readonly crypto: CryptoService,
  ) {}

  /**
   * Map request-message id -> decision DTO for the given messages.
   * `partsByMessageId` carries already-decrypted parts when the
   * caller has them (viewer/inbox); metadata listings omit it and
   * the request message is decrypted here for the decider check.
   */
  async forMessages(
    messages: Message[],
    viewer: DecisionPrincipal | null,
    partsByMessageId?: Map<string, MessagePart[]>,
  ): Promise<Map<string, MessageDecisionDto>> {
    const out = new Map<string, MessageDecisionDto>();
    if (messages.length === 0) return out;
    const cards = await this.dataSource.getRepository(DecisionCard).find({
      where: { requestMessageId: In(messages.map((m) => m.id)) },
    });
    if (cards.length === 0) return out;
    const byRequestId = new Map(messages.map((m) => [m.id, m]));
    const responseIds = cards
      .map((c) => c.responseMessageId)
      .filter((id): id is string => Boolean(id));
    const responses = responseIds.length
      ? await this.dataSource
          .getRepository(Message)
          .find({ where: { id: In(responseIds) } })
      : [];
    const responseById = new Map(responses.map((m) => [m.id, m]));
    const now = new Date();
    let viewerIsOwner = false;
    if (viewer?.kind === 'human') {
      const membership = await this.dataSource
        .getRepository(OrganizationMember)
        .findOne({
          where: { organizationId: viewer.tenantId, userId: viewer.id },
        });
      viewerIsOwner = Boolean(
        membership?.status === 'active' && membership.role === 'owner',
      );
    }
    for (const card of cards) {
      const requestMessage = byRequestId.get(card.requestMessageId);
      if (!requestMessage) continue;
      const request = this.requestData(
        requestMessage,
        partsByMessageId?.get(requestMessage.id),
      );
      const effectiveStatus =
        card.status === 'pending' && now >= new Date(card.expiresAt)
          ? 'expired'
          : card.status;
      const dto: MessageDecisionDto = {
        decision_id: card.decisionId,
        status: effectiveStatus,
        can_resolve: Boolean(
          viewer &&
            effectiveStatus === 'pending' &&
            request?.deciders.some(
              (d) => d.kind === viewer.kind && d.id === viewer.id,
            ),
        ),
        can_cancel: Boolean(
          viewer &&
            effectiveStatus === 'pending' &&
            (viewerIsOwner ||
              (card.requesterKind === viewer.kind &&
                card.requesterId === viewer.id)),
        ),
        expires_at: new Date(card.expiresAt).toISOString(),
      };
      if (card.status === 'resolved') {
        const responseMessage = card.responseMessageId
          ? responseById.get(card.responseMessageId)
          : undefined;
        const response = responseMessage
          ? this.responseData(responseMessage)
          : undefined;
        if (response) {
          dto.selected_option_id = response.option_id;
          dto.resolved_by = response.resolved_by;
          dto.resolved_at = response.resolved_at;
        } else if (card.resolvedByKind && card.resolvedById) {
          dto.resolved_by = {
            kind: card.resolvedByKind,
            id: card.resolvedById,
          };
          if (card.terminalAt) {
            dto.resolved_at = new Date(card.terminalAt).toISOString();
          }
        }
      }
      out.set(card.requestMessageId, dto);
    }
    return out;
  }

  private requestData(
    message: Message,
    parts?: MessagePart[],
  ): DecisionRequestData | undefined {
    if (parts) return decisionPartsOf(parts).request;
    try {
      const plaintext = this.crypto.decrypt(
        message.contentCiphertext,
        message.contentNonce,
        message.encryptionKeyId,
      );
      return decisionPartsOf(
        projectStoredMessageContent(message, plaintext).parts,
      ).request;
    } catch {
      return undefined;
    }
  }

  private responseData(message: Message) {
    try {
      const plaintext = this.crypto.decrypt(
        message.contentCiphertext,
        message.contentNonce,
        message.encryptionKeyId,
      );
      return decisionPartsOf(
        projectStoredMessageContent(message, plaintext).parts,
      ).response;
    } catch {
      return undefined;
    }
  }
}
