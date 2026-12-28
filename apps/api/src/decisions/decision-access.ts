import { EntityManager, IsNull, MoreThan } from 'typeorm';
import { Agent, AgentStatus } from '../database/entities/agent.entity';
import { HumanThreadGrant } from '../database/entities/human-thread-grant.entity';
import { OrganizationMember } from '../database/entities/organization-member.entity';
import { Thread } from '../database/entities/thread.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { decisionError } from './decision-errors';

/**
 * The authenticated principal attempting to resolve/cancel, already
 * bound to one tenant by its credential (agent token or human
 * session). Identity never comes from the request body.
 */
export interface DecisionPrincipal {
  kind: 'human' | 'agent';
  id: string;
  tenantId: string;
  displayName?: string | null;
  /** Agent handle for audit; humans audit as `human:<id>`. */
  handle?: string;
}

export type DecisionAccess = 'member' | 'grant' | 'owner-default';

const SHARE = { mode: 'pessimistic_read' } as const;

/**
 * Current thread access for a decision action, checked inside the
 * resolve/cancel transaction with share locks on the authority rows
 * so a concurrent revoke/removal linearises either before this
 * check (denied) or after the transaction commits.
 *
 * Being named in `deciders` grants nothing here: the caller must
 * independently be a thread member, hold an active per-thread view
 * grant (Monitor), or be the Owner on an agent–agent thread
 * (owner-default, spec §3). Cross-tenant callers get the same
 * non-disclosing `decision_not_found` as a wrong thread.
 */
export async function assertDecisionThreadAccess(
  manager: EntityManager,
  thread: Thread,
  principal: DecisionPrincipal,
  dbNow: Date,
): Promise<DecisionAccess> {
  if (principal.tenantId !== thread.tenantId) {
    throw decisionError('decision_not_found', 'Decision not found');
  }
  if (principal.kind === 'agent') {
    const agent = await manager.getRepository(Agent).findOne({
      where: { id: principal.id, tenantId: thread.tenantId },
      lock: SHARE,
    });
    if (!agent || agent.status !== AgentStatus.Active) {
      throw decisionError('decision_forbidden', 'Decision forbidden');
    }
    const member = await manager.getRepository(ThreadMember).findOne({
      where: { threadId: thread.id, agentId: principal.id },
      lock: SHARE,
    });
    if (!member) {
      throw decisionError('decision_forbidden', 'Decision forbidden');
    }
    return 'member';
  }
  const membership = await manager
    .getRepository(OrganizationMember)
    .findOne({
      where: { organizationId: thread.tenantId, userId: principal.id },
      lock: SHARE,
    });
  if (!membership || membership.status !== 'active') {
    throw decisionError('decision_forbidden', 'Decision forbidden');
  }
  const member = await manager.getRepository(ThreadMember).findOne({
    where: {
      threadId: thread.id,
      principalKind: 'human',
      humanUserId: principal.id,
    },
    lock: SHARE,
  });
  if (member) return 'member';
  const grant = await manager.getRepository(HumanThreadGrant).findOne({
    where: [
      {
        organizationId: thread.tenantId,
        userId: principal.id,
        threadId: thread.id,
        revokedAt: IsNull(),
        expiresAt: IsNull(),
      },
      {
        organizationId: thread.tenantId,
        userId: principal.id,
        threadId: thread.id,
        revokedAt: IsNull(),
        expiresAt: MoreThan(dbNow),
      },
    ],
    lock: SHARE,
  });
  if (grant) return 'grant';
  if (membership.role === 'owner') {
    const humanMembers = await manager
      .getRepository(ThreadMember)
      .count({ where: { threadId: thread.id, principalKind: 'human' } });
    if (humanMembers === 0) return 'owner-default';
  }
  throw decisionError('decision_forbidden', 'Decision forbidden');
}

/**
 * Owner-of-tenant check for the cancel exception (requester or
 * Owner). Role comes from the database membership row, never from
 * a client claim; a locked/inactive membership is not an Owner.
 */
export async function isTenantOwner(
  manager: EntityManager,
  thread: Thread,
  principal: DecisionPrincipal,
): Promise<boolean> {
  if (principal.kind !== 'human' || principal.tenantId !== thread.tenantId) {
    return false;
  }
  const membership = await manager
    .getRepository(OrganizationMember)
    .findOne({
      where: { organizationId: thread.tenantId, userId: principal.id },
      lock: SHARE,
    });
  return Boolean(
    membership &&
      membership.status === 'active' &&
      membership.role === 'owner',
  );
}
