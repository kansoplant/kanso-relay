import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { hashAgentToken } from '../auth/token.util';
import { NotFoundError, ValidationError } from '../common/errors';
import { Agent } from '../database/entities/agent.entity';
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
          registrationGeneration: String(rows[0].next_gen),
          journalId: null,
          journalLastSeq: null,
          journalLastHash: null,
          journalAnchorUpdatedAt: null,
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
        registrationGeneration: Number(registration.registrationGeneration),
        accountHomeIdentityHash: registration.accountHomeIdentityHash,
        providerThreadRefHash: registration.providerThreadRefHash,
        status: registration.status,
      };
    });
  }

  /**
   * Route cutover (either direction, P10): increments route_epoch
   * under an expectedEpoch CAS when the caller presents one (the
   * exact-run path always does) — the UPDATE only lands where
   * route_epoch still equals the expected/current epoch, a mismatch
   * is 409 route_epoch_mismatch, never a silent second cutover.
   * Refused while an admitted/in_doubt attempt is unresolved, and
   * handback to legacy is additionally refused while any attempt is
   * claimed-unacked or accepted awaiting ACK, so a cutover can
   * never strand or duplicate an in-flight delivery. Audit records
   * from/to/expected epochs.
   */
  async setRoute(
    actor: OperatorActor,
    recipientAgentId: string,
    routeMode: DeliveryRouteMode,
    registrationId: string | null,
    expectedEpoch: number | null = null,
  ) {
    return this.dataSource.transaction(async (manager) => {
      const recipient = await manager
        .getRepository(Agent)
        .findOne({ where: { id: recipientAgentId } });
      if (!recipient || recipient.tenantId !== actor.tenantId) {
        throw new NotFoundError('Recipient not found');
      }
      const repo = manager.getRepository(DeliveryRouteOwnership);
      const existing = await repo
        .createQueryBuilder('r')
        .setLock('pessimistic_write')
        .where('r.recipient_agent_id = :recipientAgentId', { recipientAgentId })
        .getOne();
      const fromRouteMode = existing?.routeMode ?? DeliveryRouteMode.Legacy;
      const fromEpoch = existing ? Number(existing.routeEpoch) : 0;
      if (expectedEpoch !== null && expectedEpoch !== fromEpoch) {
        throw new DeliveryError(
          'route_epoch_mismatch',
          'Route epoch has moved; re-read before cutover',
          { expectedEpoch, currentEpoch: fromEpoch },
        );
      }
      const blocking: { n: string }[] = await manager.query(
        `SELECT count(*) AS n FROM delivery_attempts a
           JOIN queue_entries q ON q.id = a.delivery_id
          WHERE a.recipient_agent_id = $1
            AND ((a.evidence_state IN ('admitted', 'in_doubt')
                   AND a.closed_at IS NULL)
              OR ($2 = 'legacy' AND q.status = 'claimed'
                   AND (a.closed_at IS NULL
                        OR a.evidence_state = 'accepted_to_session')))`,
        [recipientAgentId, routeMode],
      );
      if (Number(blocking[0].n) > 0) {
        throw new DeliveryError(
          'in_doubt_hold',
          routeMode === DeliveryRouteMode.Legacy
            ? 'Route handback blocked by claimed-unacked or ' +
              'accepted/ack-pending attempt'
            : 'Route cutover blocked by admitted/in_doubt attempt',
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
      const nextRegistrationId =
        routeMode === DeliveryRouteMode.AdmissionRequired
          ? registrationId
          : null;
      const now = new Date();
      const casEpoch = expectedEpoch ?? fromEpoch;
      const raw: unknown = existing
        ? await manager.query(
            `UPDATE delivery_route_ownership
                SET route_mode = $1, route_epoch = route_epoch + 1,
                    registration_id = $2, updated_by_agent_id = $3,
                    updated_at = $4
              WHERE recipient_agent_id = $5 AND route_epoch = $6
              RETURNING route_epoch`,
            [routeMode, nextRegistrationId, actor.agentId, now,
             recipientAgentId, casEpoch],
          )
        : await manager.query(
            `INSERT INTO delivery_route_ownership
               (recipient_agent_id, tenant_id, route_mode, route_epoch,
                registration_id, updated_by_agent_id, updated_at)
             VALUES ($1, $2, $3, 1, $4, $5, $6)
             ON CONFLICT (recipient_agent_id) DO NOTHING
             RETURNING route_epoch`,
            [recipientAgentId, actor.tenantId, routeMode,
             nextRegistrationId, actor.agentId, now],
          );
      // UPDATE..RETURNING yields [rows, affected]; INSERT yields rows.
      const updated = (
        Array.isArray((raw as unknown[])[0]) ? (raw as unknown[])[0] : raw
      ) as { route_epoch: string }[];
      if (updated.length === 0) {
        throw new DeliveryError(
          'route_epoch_mismatch',
          'Route epoch changed concurrently; re-read before cutover',
          { expectedEpoch: casEpoch },
        );
      }
      const toEpoch = Number(updated[0].route_epoch);
      await this.audit.log({
        tenantId: actor.tenantId,
        actor: actor.handle,
        actorAgentId: actor.agentId,
        action: 'delivery.route_cutover',
        targetType: 'agent',
        targetId: recipientAgentId,
        metadata: {
          routeMode,
          routeEpoch: toEpoch,
          fromRouteMode,
          fromRouteEpoch: fromEpoch,
          toRouteMode: routeMode,
          toRouteEpoch: toEpoch,
          expectedEpoch,
          registrationId: nextRegistrationId,
        },
      });
      return {
        recipientAgentId,
        routeMode,
        routeEpoch: toEpoch,
        fromRouteMode,
        fromRouteEpoch: fromEpoch,
        expectedEpoch,
        registrationId: nextRegistrationId,
      };
    });
  }

}
