import { EntityManager, In } from 'typeorm';
import {
  decisionArtifactGuaranteeUntil,
  type DecisionRequestData,
} from '@kanso-relay/shared';
import { Agent } from '../database/entities/agent.entity';
import {
  DecisionCard,
  DecisionTombstone,
} from '../database/entities/decision-card.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import { decisionError } from './decision-errors';

type RepoSource = Pick<EntityManager, 'getRepository'>;

/**
 * Send-time decision registration, called by the messaging send core
 * inside the same transaction as the request message + queue fanout,
 * so a card never exists without its state row (or vice versa).
 * Only opaque fields are stored; options/deciders stay in the
 * encrypted message.
 */
export async function assertDecisionSendable(
  source: RepoSource,
  tenantId: string,
  request: DecisionRequestData,
): Promise<void> {
  const [existing, tombstone] = await Promise.all([
    source
      .getRepository(DecisionCard)
      .findOne({ where: { decisionId: request.decision_id } }),
    source
      .getRepository(DecisionTombstone)
      .findOne({ where: { decisionId: request.decision_id } }),
  ]);
  if (existing || tombstone) {
    throw decisionError(
      'decision_validation_failed',
      'decision_id is already in use',
    );
  }
  // Deciders must be known principals of this tenant (a typo'd id
  // would make an unresolvable card), but naming one grants no
  // thread access — that is rechecked at resolve time.
  const agentIds = request.deciders
    .filter((d) => d.kind === 'agent')
    .map((d) => d.id);
  if (agentIds.length > 0) {
    const agents = await source.getRepository(Agent).find({
      where: { id: In(agentIds), tenantId },
      select: { id: true },
    });
    if (agents.length !== agentIds.length) {
      throw decisionError(
        'decision_validation_failed',
        'deciders must reference agents in this organization',
      );
    }
  }
  const humanIds = request.deciders
    .filter((d) => d.kind === 'human')
    .map((d) => d.id);
  if (humanIds.length > 0) {
    const members = await source.getRepository(OrganizationMember).find({
      where: { organizationId: tenantId, userId: In(humanIds) },
      select: { userId: true },
    });
    if (members.length !== humanIds.length) {
      throw decisionError(
        'decision_validation_failed',
        'deciders must reference members of this organization',
      );
    }
  }
}

export interface RegisterDecisionInput {
  request: DecisionRequestData;
  tenantId: string;
  threadId: string;
  requestMessageId: string;
  requesterKind: 'human' | 'agent';
  requesterId: string;
  createdAt: Date;
}

/** Insert the pending state row; caller owns the transaction. */
export async function registerDecisionCard(
  manager: EntityManager,
  input: RegisterDecisionInput,
): Promise<DecisionCard> {
  const expiresAt = new Date(input.request.expires_at);
  const repo = manager.getRepository(DecisionCard);
  return repo.save(
    repo.create({
      decisionId: input.request.decision_id,
      tenantId: input.tenantId,
      threadId: input.threadId,
      requestMessageId: input.requestMessageId,
      responseMessageId: null,
      requesterKind: input.requesterKind,
      requesterId: input.requesterId,
      status: 'pending',
      createdAt: input.createdAt,
      expiresAt,
      terminalAt: null,
      resolvedByKind: null,
      resolvedById: null,
      artifactGuaranteeUntil: decisionArtifactGuaranteeUntil(
        input.createdAt,
        expiresAt,
      ),
    }),
  );
}

/** True for a decision-id unique violation racing the pre-check. */
export function isDecisionIdConflict(err: unknown): boolean {
  const record = err as {
    code?: string;
    constraint?: string;
    driverError?: { code?: string; constraint?: string };
  };
  const code = record?.code ?? record?.driverError?.code;
  const constraint = record?.constraint ?? record?.driverError?.constraint;
  return (
    code === '23505' &&
    typeof constraint === 'string' &&
    constraint.includes('decision_cards')
  );
}
