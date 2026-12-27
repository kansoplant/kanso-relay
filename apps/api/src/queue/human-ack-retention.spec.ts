/**
 * ACK retention regression (ADR-0033): acking the last agent queue
 * entry of a human-participant message must not shorten shared
 * retention to acked+24h; agent-only messages keep the old TTL.
 */
import { Message } from '../database/entities/message.entity';
import { QueueEntry } from '../database/entities/queue-entry.entity';
import { ThreadMember } from '../database/entities/thread-member.entity';
import { QueueAck } from './queue-ack';

const AGENT = '11111111-1111-4111-8111-111111111111';
const BATCH = '22222222-2222-4222-8222-222222222222';
const ENTRY = '33333333-3333-4333-8333-333333333333';
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444';

function harness(humanMembers: number, expiresAt: Date | null) {
  const message = {
    id: MESSAGE_ID, threadId: 'thread-1', status: 'delivered',
    ackedAt: null, expiresAt,
  };
  const entryRepo = {
    findOne: jest.fn().mockResolvedValue({ id: ENTRY }),
    count: jest.fn().mockResolvedValue(0),
  };
  const messageRepo = {
    findOne: jest.fn().mockResolvedValue(message),
    save: jest.fn(async (row: unknown) => row),
  };
  const memberRepo = { count: jest.fn().mockResolvedValue(humanMembers) };
  const repos = new Map<unknown, unknown>([
    [QueueEntry, entryRepo], [Message, messageRepo], [ThreadMember, memberRepo],
  ]);
  const manager = {
    getRepository: (entity: unknown) => repos.get(entity),
    query: jest.fn(async (sql: string) =>
      sql.includes('UPDATE queue_entries')
        ? [[{ id: ENTRY, message_id: MESSAGE_ID }], 1]
        : []),
  };
  const dataSource = {
    transaction: async (cb: (m: unknown) => Promise<unknown>) => cb(manager),
  };
  return { ack: new QueueAck(dataSource as never), message };
}

describe('queue ACK shared retention', () => {
  it('human-participant message stays retained after final ACK', async () => {
    const { ack, message } = harness(1, null);
    const result = await ack.ack(AGENT, BATCH, [ENTRY]);
    expect(result.acked).toEqual([ENTRY]);
    expect(message.status).toBe('acked');
    expect(message.expiresAt).toBeNull();
  });

  it('human-participant expiry is cleared, never shortened', async () => {
    const soon = new Date(Date.now() + 60_000);
    const { ack, message } = harness(2, soon);
    await ack.ack(AGENT, BATCH, [ENTRY]);
    expect(message.expiresAt).toBeNull();
  });

  it('agent-only message keeps acked+24h TTL', async () => {
    const later = new Date(Date.now() + 7 * 24 * 3600_000);
    const { ack, message } = harness(0, later);
    await ack.ack(AGENT, BATCH, [ENTRY]);
    expect(message.expiresAt).not.toBeNull();
    expect(message.expiresAt!.getTime()).toBeLessThan(later.getTime());
  });
});
