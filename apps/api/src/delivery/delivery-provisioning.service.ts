import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { hashAgentToken } from '../auth/token.util';
import { NotFoundError, ValidationError } from '../common/errors';
import { Agent } from '../database/entities/agent.entity';
import { DeliveryAttempt } from '../database/entities/delivery-attempt.entity';
import {
  DeliveryNode,
  DeliveryNodeStatus,
} from '../database/entities/delivery-node.entity';
import {
  DeliveryRegistration,
  DeliveryRegistrationStatus,
  DeliveryRouteMode,
  DeliveryRouteOwnership,
} from '../database/entities/delivery-registration.entity';
import { AUDIT_LOGGER, IAuditLogger } from '../ports/policy-audit.port';
import { holdAdmittedAttempts } from './delivery-attempts';
import { DeliveryError, assertCode, assertOpaqueRef, sha256Hex } from './delivery.types';
import type { OperatorActor } from './delivery-operator.service';

/**
 * Operator provisioning (admin scope): node credentials,
 * registrations with monotonic session generation, and route
 * cutover with monotonic route_epoch (S1 §8.3, §10.2). Cutover is
 * refused while an admitted/in_doubt attempt is unresolved.
 */
@Injectable()
export class DeliveryProvisioningService {
  constructor(
    private readonly dataSource: DataSource,
    @Inject(AUDIT_LOGGER) private readonly audit: IAuditLogger,
  ) {}

  async createNode(actor: OperatorActor, name: string) {
    if (!name || name.length > 128) {
      throw new ValidationError('name must be 1..128 chars');
    }
    const token = `kn_${randomBytes(32).toString('hex')}`;
    const repo = this.dataSource.getRepository(DeliveryNode);
    const node = await repo.save(
      repo.create({
        tenantId: actor.tenantId,
        name,
        tokenHash: hashAgentToken(token),
        tokenPrefix: token.slice(0, 10),
        status: DeliveryNodeStatus.Active,
        revokedAt: null,
      }),
    );
    await this.audit.log({
      tenantId: actor.tenantId,
      actor: actor.handle,
      actorAgentId: actor.agentId,
      action: 'delivery.node_create',
      targetType: 'delivery_node',
      targetId: node.id,
      metadata: { name },
    });
    // Plaintext shown exactly once, like agent tokens.
    return { nodeId: node.id, name: node.name, token };
  }

  async createRegistration(
    actor: OperatorActor,
    body: Record<string, unknown>,
  ) {
    const nodeId = String(body.nodeId ?? '');
    const recipientAgentId = String(body.recipientAgentId ?? '');
    const providerKind = assertCode(body.providerKind, 'providerKind');
    const sessionRef = assertOpaqueRef(body.providerSessionRef, 'providerSessionRef');
    const threadRef =
      body.providerThreadRef == null
        ? null
        : assertOpaqueRef(body.providerThreadRef, 'providerThreadRef');
    const home = assertOpaqueRef(body.accountHomeIdentity, 'accountHomeIdentity');
    return this.dataSource.transaction(async (manager) => {
      const node = await manager
        .getRepository(DeliveryNode)
        .findOne({ where: { id: nodeId } });
      const recipient = await manager
        .getRepository(Agent)
        .findOne({ where: { id: recipientAgentId } });
      if (
        !node ||
        node.tenantId !== actor.tenantId ||
        node.status !== DeliveryNodeStatus.Active ||
        !recipient ||
        recipient.tenantId !== actor.tenantId
      ) {
        throw new NotFoundError('Node or recipient not found');
      }
      const repo = manager.getRepository(DeliveryRegistration);
      const previous = await repo.findOne({
        where: {
          nodeId,
          recipientAgentId,
          providerKind,
          status: DeliveryRegistrationStatus.Active,
        },
      });
      const rows: { next_gen: string }[] = await manager.query(
        `SELECT COALESCE(MAX(session_generation), 0) + 1 AS next_gen
           FROM delivery_registrations
          WHERE node_id = $1 AND recipient_agent_id = $2
            AND provider_kind = $3`,
        [nodeId, recipientAgentId, providerKind],
      );
      if (previous) {
        previous.status = DeliveryRegistrationStatus.Superseded;
        await repo.save(previous);
        await holdAdmittedAttempts(manager, previous.id, 'registration_superseded');
      }
      const registration = await repo.save(
        repo.create({
          tenantId: actor.tenantId,
          nodeId,
          recipientAgentId,
          providerKind,
          providerSessionRefHash: sha256Hex(sessionRef),
          providerThreadRefHash: threadRef ? sha256Hex(threadRef) : null,
          accountHomeIdentityHash: sha256Hex(home),
          sessionGeneration: String(rows[0].next_gen),
          status: DeliveryRegistrationStatus.Active,
          revokedAt: null,
        }),
      );
      await this.audit.log({
        tenantId: actor.tenantId,
        actor: actor.handle,
        actorAgentId: actor.agentId,
        action: 'delivery.registration_create',
        targetType: 'delivery_registration',
        targetId: registration.id,
        metadata: {
          nodeId,
          recipientAgentId,
          providerKind,
          sessionGeneration: Number(registration.sessionGeneration),
        },
      });
      return {
        registrationId: registration.id,
        nodeId,
        recipientAgentId,
        providerKind,
        sessionGeneration: Number(registration.sessionGeneration),
        status: registration.status,
      };
    });
  }

  /**
   * Route cutover (either direction) increments route_epoch and is
   * refused while an admitted/in_doubt attempt is unresolved, so a
   * cutover can never strand or duplicate an in-flight delivery.
   */
  async setRoute(
    actor: OperatorActor,
    recipientAgentId: string,
    routeMode: DeliveryRouteMode,
    registrationId: string | null,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const recipient = await manager
        .getRepository(Agent)
        .findOne({ where: { id: recipientAgentId } });
      if (!recipient || recipient.tenantId !== actor.tenantId) {
        throw new NotFoundError('Recipient not found');
      }
      const blocking = await manager
        .getRepository(DeliveryAttempt)
        .createQueryBuilder('a')
        .where('a.recipient_agent_id = :recipientAgentId', { recipientAgentId })
        .andWhere("a.evidence_state IN ('admitted', 'in_doubt')")
        .andWhere('a.closed_at IS NULL')
        .getCount();
      if (blocking > 0) {
        throw new DeliveryError(
          'in_doubt_hold',
          'Route cutover blocked by admitted/in_doubt attempt',
        );
      }
      if (routeMode === DeliveryRouteMode.AdmissionRequired) {
        const registration = registrationId
          ? await manager
              .getRepository(DeliveryRegistration)
              .findOne({ where: { id: registrationId } })
          : null;
        if (
          !registration ||
          registration.status !== DeliveryRegistrationStatus.Active ||
          registration.recipientAgentId !== recipientAgentId ||
          registration.tenantId !== actor.tenantId
        ) {
          throw new DeliveryError(
            'binding_mismatch',
            'admission_required needs an active registration for the recipient',
          );
        }
      }
      const repo = manager.getRepository(DeliveryRouteOwnership);
      const existing = await repo.findOne({ where: { recipientAgentId } });
      const route = await repo.save(
        repo.create({
          recipientAgentId,
          tenantId: actor.tenantId,
          routeMode,
          routeEpoch: String(
            (existing ? Number(existing.routeEpoch) : 0) + 1,
          ),
          registrationId:
            routeMode === DeliveryRouteMode.AdmissionRequired
              ? registrationId
              : null,
          updatedByAgentId: actor.agentId,
          updatedAt: new Date(),
        }),
      );
      await this.audit.log({
        tenantId: actor.tenantId,
        actor: actor.handle,
        actorAgentId: actor.agentId,
        action: 'delivery.route_cutover',
        targetType: 'agent',
        targetId: recipientAgentId,
        metadata: {
          routeMode,
          routeEpoch: Number(route.routeEpoch),
          registrationId: route.registrationId,
        },
      });
      return {
        recipientAgentId,
        routeMode: route.routeMode,
        routeEpoch: Number(route.routeEpoch),
        registrationId: route.registrationId,
      };
    });
  }

}
