/**
 * Transport-TTL queue-entry expiry for the decision fake: mirrors
 * `expireDecisionQueueEntries` (unacked 7d, acked 24h, dead-letter
 * 14d; entry rows only, artifacts kept) over the fake tables.
 * Returns the TypeORM DELETE ... RETURNING shape [rows, count].
 */
type Row = Record<string, unknown>;
type Table = Map<string, Row>;

export function expireFakeDecisionQueueEntries(
  tables: Map<unknown, Table>,
  entities: Record<string, unknown>,
  params: unknown[],
): [Row[], number] {
  const [tenantId, unackedCutoff, ackedCutoff, deadCutoff] =
    params as [string | null, Date, Date, Date];
  const tableFor = (entity: unknown): Table =>
    tables.get(entity) ?? new Map();
  const decisionMessageIds = new Set<string>();
  for (const card of tableFor(entities.DecisionCard).values()) {
    decisionMessageIds.add(String(card.requestMessageId));
    if (card.responseMessageId) {
      decisionMessageIds.add(String(card.responseMessageId));
    }
  }
  const out: Row[] = [];
  for (const [pk, row] of [...tableFor(entities.QueueEntry)]) {
    if (!decisionMessageIds.has(String(row.messageId))) continue;
    if (tenantId && row.tenantId !== tenantId) continue;
    const createdAt = (row.createdAt as Date | undefined) ??
      (tableFor(entities.Message).get(String(row.messageId))
        ?.createdAt as Date | undefined);
    const expired =
      ((row.status === 'pending' || row.status === 'claimed') &&
        createdAt !== undefined && createdAt <= unackedCutoff) ||
      (row.status === 'acked' &&
        row.ackedAt instanceof Date && row.ackedAt <= ackedCutoff) ||
      (row.status === 'dead_letter' &&
        createdAt !== undefined && createdAt <= deadCutoff);
    if (expired) {
      tableFor(entities.QueueEntry).delete(pk);
      out.push({ id: row.id });
    }
  }
  return [out, out.length];
}
