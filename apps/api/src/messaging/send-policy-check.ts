/**
 * Recipient policy check for one send (ADR-0033): resolves each
 * recipient's live active state and applies thread-send-policy.
 * Agent->agent still goes through the allowlist port; mixed/human
 * pairs are allowed strictly as current members of this thread.
 */
import { ForbiddenException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AgentStatus } from '../database/entities/agent.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import type { ThreadMember } from '../database/entities/thread-member.entity';
import { canSendInThread } from '../policy/thread-send-policy';
import type { IAgentResolver, IPolicyChecker } from '../ports/policy-audit.port';
import type { SenderPrincipal } from './principal';

export async function assertRecipientsAllowed(
  dataSource: DataSource,
  policy: IPolicyChecker,
  agents: IAgentResolver,
  sender: SenderPrincipal,
  tenantId: string,
  recipients: ThreadMember[],
): Promise<void> {
  for (const recipient of recipients) {
    const recipientKind = recipient.principalKind === 'human' ? 'human' : 'agent';
    let recipientActive = true;
    if (recipientKind === 'agent') {
      const agent = recipient.agentId
        ? await agents.findById(recipient.agentId)
        : null;
      recipientActive = Boolean(agent) &&
        agent!.tenantId === tenantId &&
        (agent!.status === undefined || agent!.status === AgentStatus.Active);
    } else {
      const membership = await dataSource
        .getRepository(OrganizationMember)
        .findOne({
          where: { organizationId: tenantId, userId: recipient.humanUserId ?? '' },
        });
      recipientActive = Boolean(membership) &&
        membership!.status === 'active' && membership!.role !== 'monitor';
    }
    const allowlistAllows =
      sender.kind === 'agent' && recipientKind === 'agent' && recipient.agentId
        ? await policy.canMessage(sender.agentId, recipient.agentId)
        : undefined;
    if (!canSendInThread({
      senderKind: sender.kind,
      recipientKind,
      sameTenant: true,
      bothMembers: true,
      recipientActive,
      senderActive: true,
      allowlistAllows,
    })) {
      throw new ForbiddenException(
        sender.kind === 'agent' && recipientKind === 'agent'
          ? 'Allowlist does not permit messaging a thread member'
          : 'Thread policy does not permit messaging a thread member',
      );
    }
  }
}
