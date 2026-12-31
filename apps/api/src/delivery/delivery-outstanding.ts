import { DataSource } from 'typeorm';
import { NotFoundError } from '../common/errors';
import {
  OutstandingCheckRequest,
  commandIdFor,
} from './delivery-disposition.types';
import {
  applyJournalAnchor,
  lockRegistration,
} from './delivery-journal-anchor';
import { DeliveryRouteOwnership } from '../database/entities/delivery-registration.entity';
import { AuthenticatedNode, DeliveryError, sha256Hex } from './delivery.types';

const OUTSTANDING_CAP = 1000;

/**
 * Outstanding enumeration (G3/P8): one transaction locks the
 * registration, validates/advances the journal anchor, and
 * enumerates every open attempt for the recipient (any
 * registration) in a single page. Over the cap is a conflict
 * hold, never a partial zero. Projection states are the client
 * gate's admitted/in_doubt/canonical_pending/ack_pending.
 */
export async function outstandingCheck(
  dataSource: DataSource,
  node: AuthenticatedNode,
  req: OutstandingCheckRequest,
) {
  return dataSource.transaction(async (manager) => {
    const registration = await lockRegistration(
      manager, req.registrationId,
    );
    if (
      !registration ||
      registration.tenantId !== node.tenantId ||
      registration.nodeId !== node.nodeId
    ) {
      throw new NotFoundError('Registration not found');
    }
    await applyJournalAnchor(manager, registration, req.journalAnchor);
    const route = await manager
      .getRepository(DeliveryRouteOwnership)
      .findOne({ where: { recipientAgentId: registration.recipientAgentId } });
    const routeEpoch = route ? Number(route.routeEpoch) : 0;
    const rows: {
      delivery_id: string; attempt_id: string;
      registration_id: string; command_id: string | null;
      evidence_state: string; queue_status: string;
    }[] = await manager.query(
      `SELECT a.delivery_id, a.id AS attempt_id, a.registration_id,
              a.command_id, a.evidence_state, q.status AS queue_status
         FROM delivery_attempts a
         JOIN queue_entries q ON q.id = a.delivery_id
        WHERE a.tenant_id = $1 AND a.recipient_agent_id = $2
          AND q.status NOT IN ('acked', 'dead_letter')
          AND (a.closed_at IS NULL
               OR (a.evidence_state = 'accepted_to_session'
                   AND q.status = 'claimed'))
          AND a.evidence_state NOT IN
            ('refused_before_inject', 'failed_definite')
        ORDER BY a.created_at ASC, a.id ASC
        LIMIT $3`,
      [node.tenantId, registration.recipientAgentId, OUTSTANDING_CAP + 1],
    );
    if (rows.length > OUTSTANDING_CAP) {
      throw new DeliveryError(
        'outstanding_conflict',
        'Outstanding enumeration exceeds the single-page cap; ' +
          'hold, never a partial zero',
        { detailCode: 'outstanding_over_cap', cap: OUTSTANDING_CAP },
      );
    }
    const attempts = rows.map((row) => ({
      deliveryId: row.delivery_id,
      attemptId: row.attempt_id,
      commandId: row.command_id ??
        commandIdFor(row.registration_id, row.attempt_id),
      state: row.evidence_state === 'accepted_to_session'
        ? 'ack_pending'
        : row.evidence_state === 'admitted'
          ? 'admitted'
          : row.evidence_state === 'in_doubt'
            ? 'in_doubt'
            : 'canonical_pending',
    }));
    const snapshotVersion = `snap:${sha256Hex(JSON.stringify([
      registration.id, req.journalAnchor, attempts,
    ]))}`;
    return {
      registrationId: registration.id,
      nodeId: registration.nodeId,
      recipientAgentId: registration.recipientAgentId,
      registrationGeneration: Number(registration.registrationGeneration),
      providerThreadRefHash: registration.providerThreadRefHash,
      accountHomeIdentityHash: registration.accountHomeIdentityHash,
      routeEpoch,
      provenance: {
        nodeId: registration.nodeId,
        registrationId: registration.id,
        registrationGeneration: Number(registration.registrationGeneration),
        routeEpoch,
        accountHomeIdentityHash: registration.accountHomeIdentityHash,
        providerThreadRefHash: registration.providerThreadRefHash,
      },
      snapshotVersion,
      requestCursor: null,
      nextCursor: null,
      continuityAnchor: req.journalAnchor,
      journalAnchor: req.journalAnchor,
      outstanding: attempts.length,
      attempts,
    };
  });
}
