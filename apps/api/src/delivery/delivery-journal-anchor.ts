import { EntityManager } from 'typeorm';
import { DeliveryRegistration } from '../database/entities/delivery-registration.entity';
import { JournalAnchor } from './delivery-disposition.types';
import { DeliveryError } from './delivery.types';

/**
 * Journal continuity anchor (G3): the server remembers the last
 * journal position presented for a registration and only accepts
 * monotonic movement of the same journal — same journal id, seq
 * never regressing, equal seq means equal hash. A different journal,
 * a regressed seq, or a forked hash at the same seq is a conflict
 * hold, never a silent rebind: continuity is what makes a
 * zero-outstanding enumeration mean anything after a restart.
 * Callers hold the registration row lock (lockRegistration) inside
 * the same transaction as the check/grant they anchor.
 */
export async function lockRegistration(
  manager: EntityManager,
  registrationId: string,
): Promise<DeliveryRegistration | null> {
  return manager
    .getRepository(DeliveryRegistration)
    .createQueryBuilder('r')
    .setLock('pessimistic_write')
    .where('r.id = :registrationId', { registrationId })
    .getOne();
}

export async function applyJournalAnchor(
  manager: EntityManager,
  registration: DeliveryRegistration,
  anchor: JournalAnchor,
  now = new Date(),
): Promise<void> {
  if (registration.journalId !== null) {
    const storedSeq = Number(registration.journalLastSeq);
    if (
      registration.journalId !== anchor.journalId ||
      anchor.lastSeq < storedSeq ||
      (anchor.lastSeq === storedSeq &&
        registration.journalLastHash !== anchor.lastHash)
    ) {
      throw new DeliveryError(
        'outstanding_conflict',
        'Journal anchor does not continue the registered journal; ' +
          'hold and reconcile, do not claim',
        {
          detailCode: 'continuity_anchor_mismatch',
          storedLastSeq: storedSeq,
          presentedLastSeq: anchor.lastSeq,
        },
      );
    }
    if (anchor.lastSeq === storedSeq) return;
  }
  registration.journalId = anchor.journalId;
  registration.journalLastSeq = String(anchor.lastSeq);
  registration.journalLastHash = anchor.lastHash;
  registration.journalAnchorUpdatedAt = now;
  await manager.getRepository(DeliveryRegistration).save(registration);
}
