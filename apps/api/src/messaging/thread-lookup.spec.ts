import { ThreadLookup } from './thread-lookup';

/**
 * M8.6 PR2: display names are projected only when the caller opts in
 * (participant / granted viewer). The default DTO — used by admin
 * metadata-only paths — must not carry the field at all.
 */
describe('ThreadLookup display-name projection', () => {
  const agents = {
    findByIds: jest.fn(async () => new Map([
      ['a1', { id: 'a1', handle: 'muse-hanah', displayName: 'Hanah', title: 'Chief Agent' }],
      ['a2', { id: 'a2', handle: 'muse-peter', displayName: null }],
    ])),
  };
  const dataSource = {
    getRepository: jest.fn((entity: { name: string }) => {
      if (entity.name === 'Thread') {
        return {
          findOne: jest.fn(async () => ({
            id: 't1', kind: 'dm', createdByAgentId: 'a1',
            createdAt: new Date('2026-12-17T01:00:00Z'),
            updatedAt: new Date('2026-12-17T02:00:00Z'),
          })),
        };
      }
      if (entity.name === 'ThreadMember') {
        return {
          find: jest.fn(async () => [
            { id: 'm1', threadId: 't1', agentId: 'a1', joinedAt: new Date() },
            { id: 'm2', threadId: 't1', agentId: 'a2', joinedAt: new Date() },
          ]),
        };
      }
      return {
        createQueryBuilder: jest.fn(() => ({
          select: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          getRawOne: jest.fn(async () => ({ max: null })),
        })),
      };
    }),
  };
  const lookup = new ThreadLookup(dataSource as never, agents as never);

  it('omits agentDisplayName by default (admin metadata-only)', async () => {
    const dto = await lookup.loadThreadDto('t1');
    expect(dto.members.map((m) => m.agentHandle)).toEqual(['muse-hanah', 'muse-peter']);
    for (const member of dto.members) {
      expect(member).not.toHaveProperty('agentDisplayName');
      expect(member).not.toHaveProperty('agentTitle');
    }
  });

  it('projects agentDisplayName when opted in (participant/viewer)', async () => {
    const dto = await lookup.loadThreadDto('t1', { includeDisplayNames: true });
    expect(dto.members.map((m) => m.agentDisplayName)).toEqual(['Hanah', null]);
    expect(dto.members.map((m) => m.agentTitle)).toEqual(['Chief Agent', null]);
  });
});
