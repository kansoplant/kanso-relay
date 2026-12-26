import { DispositionOperations } from './disposition-operations';
import { MessageOperations } from './message-operations';

const MSG = '00000000-0000-4000-8000-0000000000m1'.replace('m', 'a');
const RECIPIENT = '00000000-0000-4000-8000-0000000000b2';
const THREAD = '00000000-0000-4000-8000-0000000000c3';

function build(over: Record<string, unknown> = {}) {
  const record = {
    id: 'd1',
    tenantId: 't',
    messageId: MSG,
    recipientAgentId: RECIPIENT,
    disposition: 'quarantined',
    reasonCode: 'untrusted_sender',
    createdAt: new Date('2026-12-25T14:00:00Z'),
  };
  const repos: Record<string, unknown> = {
    Message: {
      findOne: jest.fn().mockResolvedValue(
        over.message === undefined
          ? { id: MSG, tenantId: 't', threadId: THREAD }
          : over.message,
      ),
    },
    QueueEntry: {
      findOne: jest.fn().mockResolvedValue(
        over.entry === undefined ? { id: 'q1' } : over.entry,
      ),
    },
    MessageDispositionRecord: {
      findOne: jest.fn().mockResolvedValue(over.existing ?? null),
      create: jest.fn((row: unknown) => row),
      save: jest.fn().mockResolvedValue(record),
      find: jest.fn().mockResolvedValue([record]),
    },
  };
  const dataSource = {
    getRepository: (entity: { name: string }) => repos[entity.name],
  };
  const agents = {
    findById: jest.fn().mockResolvedValue(
      { handle: 'muse-ethan', displayName: 'Ethan' }),
  };
  return {
    ops: new DispositionOperations(dataSource as never, agents as never),
    repos,
    record,
  };
}

describe('DispositionOperations (ADR-0031)', () => {
  it('records a recipient disposition metadata-only', async () => {
    const { ops } = build();
    const dto = await ops.report(
      RECIPIENT, MSG, 'quarantined', 'untrusted_sender',
    );
    expect(dto).toMatchObject({
      messageId: MSG,
      recipientHandle: 'muse-ethan',
      recipientDisplayName: 'Ethan',
      disposition: 'quarantined',
      duplicate: false,
    });
  });

  it('same disposition replays as duplicate, different conflicts', async () => {
    const { ops, record } = build({ existing: undefined });
    const again = build({ existing: record }).ops;
    await expect(
      again.report(RECIPIENT, MSG, 'quarantined', 'untrusted_sender'),
    ).resolves.toMatchObject({ duplicate: true });
    await expect(
      again.report(RECIPIENT, MSG, 'rejected', 'untrusted_sender'),
    ).rejects.toMatchObject({ status: 409 });
    expect(ops).toBeDefined();
  });

  it('history read projects duplicate=false, not a replay', async () => {
    const { ops } = build();
    const byId = await ops.byMessageIds([MSG]);
    expect(byId.get(MSG)).toEqual([
      expect.objectContaining({
        messageId: MSG,
        recipientHandle: 'muse-ethan',
        recipientDisplayName: 'Ethan',
        disposition: 'quarantined',
        duplicate: false,
      }),
    ]);
    await expect(ops.byMessageIds([])).resolves.toEqual(new Map());
  });

  it('rejects non-recipients, unknown messages and bad enums', async () => {
    await expect(
      build({ entry: null }).ops.report(
        RECIPIENT, MSG, 'quarantined', 'untrusted_sender',
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      build({ message: null }).ops.report(
        RECIPIENT, MSG, 'quarantined', 'untrusted_sender',
      ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      build().ops.report(RECIPIENT, MSG, 'ignored', 'untrusted_sender'),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe('thread: destination (ADR-0031)', () => {
  it('routes thread: and group: into the exact thread', async () => {
    const ops = Object.create(MessageOperations.prototype) as MessageOperations;
    const send = jest.fn().mockResolvedValue({ messageId: MSG });
    (ops as unknown as { sendMessageInput: unknown }).sendMessageInput = send;
    const input = { text: 'hi', idempotencyKey: MSG };
    await ops.sendToRecipientInput(RECIPIENT, `thread:${THREAD}`, input);
    await ops.sendToRecipientInput(RECIPIENT, `group:${THREAD}`, input);
    expect(send).toHaveBeenNthCalledWith(1, RECIPIENT, THREAD, input);
    expect(send).toHaveBeenNthCalledWith(2, RECIPIENT, THREAD, input);
    await expect(
      ops.sendToRecipientInput(RECIPIENT, 'thread:not-a-uuid', input),
    ).rejects.toMatchObject({ status: 422 });
  });
});
