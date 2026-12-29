import { EntityManager } from 'typeorm';
import { NotFoundError } from '../common/errors';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { DeliveryAttempt } from '../database/entities/delivery-attempt.entity';

/**
 * Canonical lock order for admission/evidence/reconcile: queue
 * entry first, then attempt. Every writer that touches both takes
 * locks in this order so concurrent grant/receipt/requeue paths
 * serialise instead of deadlocking into ambiguous outcomes.
 */
export async function lockDeliveryAttempt(
  manager: EntityManager,
  deliveryId: string,
  attemptId: string,
): Promise<{ entry: QueueEntry; attempt: DeliveryAttempt }> {
  const entry = await manager
    .getRepository(QueueEntry)
    .createQueryBuilder('q')
    .setLock('pessimistic_write')
    .where('q.id = :deliveryId', { deliveryId })
    .getOne();
  const attempt = await manager
    .getRepository(DeliveryAttempt)
    .createQueryBuilder('a')
    .setLock('pessimistic_write')
    .where('a.id = :attemptId', { attemptId })
    .andWhere('a.delivery_id = :deliveryId', { deliveryId })
    .getOne();
  if (!entry || !attempt) {
    throw new NotFoundError('Delivery attempt not found');
  }
  return { entry, attempt };
}
