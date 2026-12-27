import { describe, expect, it } from 'vitest';
import {
  agentNameParts, memberLabelList, memberLabels, personLabel,
  senderLabel, splitAgentTitle, threadNameTitle,
} from './display-name';

const member = (
  agentId: string, agentHandle: string,
  agentDisplayName?: string | null, agentTitle?: string | null,
) => ({ agentId, agentHandle, agentDisplayName, agentTitle });

describe('display names (M8.6 PR2)', () => {
  it('shows the friendly name instead of the handle', () => {
    expect(memberLabelList([
      member('a1', 'muse-hanah', 'Hanah'),
      member('a2', 'muse-peter', 'Peter'),
    ])).toEqual(['Hanah', 'Peter']);
  });

  it('falls back to @handle when the display name is missing or blank', () => {
    expect(memberLabelList([
      member('a1', 'muse-hanah', null),
      member('a2', 'muse-peter', '  '),
      member('a3', 'codex-coordinator-ks-relay'),
    ])).toEqual(['@muse-hanah', '@muse-peter', '@codex-coordinator-ks-relay']);
  });

  it('falls back to @handle for every member sharing a display name', () => {
    const labels = memberLabels([
      member('a1', 'muse-hanah', 'Hanah'),
      member('a2', 'hanah-backup', 'hanah'),
      member('a3', 'muse-peter', 'Peter'),
    ]);
    expect(labels.get('a1')).toBe('@muse-hanah');
    expect(labels.get('a2')).toBe('@hanah-backup');
    expect(labels.get('a3')).toBe('Peter');
  });

  it('labels a sender who is no longer a member', () => {
    const members = [member('a1', 'muse-hanah', 'Hanah')];
    expect(senderLabel(
      { senderAgentId: 'a9', senderHandle: 'muse-ethan', senderDisplayName: 'Ethan' },
      members,
    )).toBe('Ethan');
    expect(senderLabel(
      { senderAgentId: 'a9', senderHandle: 'hanah-2', senderDisplayName: 'Hanah' },
      members,
    )).toBe('@hanah-2');
    expect(senderLabel(
      { senderAgentId: 'a1', senderHandle: 'muse-hanah', senderDisplayName: 'Hanah' },
      members,
    )).toBe('Hanah');
  });

  it('keeps plain handles for the admin metadata projection (field absent)', () => {
    expect(memberLabelList([
      { agentId: 'a1', agentHandle: 'muse-hanah' },
      { agentId: 'a2', agentHandle: 'muse-peter' },
    ])).toEqual(['muse-hanah', 'muse-peter']);
  });

  it('splits the job title out of a stored display name', () => {
    expect(splitAgentTitle('Peter — Content Marketing Specialist'))
      .toEqual({ name: 'Peter', title: 'Content Marketing Specialist' });
    expect(splitAgentTitle('Hanah – Chief Agent'))
      .toEqual({ name: 'Hanah', title: 'Chief Agent' });
    // Trial row before normalisation: plain hyphen, title null.
    expect(splitAgentTitle('Hanah - Chief Agent'))
      .toEqual({ name: 'Hanah', title: 'Chief Agent' });
    expect(agentNameParts('Hanah - Chief Agent', null))
      .toEqual({ name: 'Hanah', title: 'Chief Agent' });
    expect(splitAgentTitle('Mary-Jane')).toEqual({ name: 'Mary-Jane', title: null });
    expect(splitAgentTitle(null)).toEqual({ name: null, title: null });
  });

  it('prefers the stored title field over the legacy split', () => {
    expect(agentNameParts('Peter', 'Content Marketing Specialist'))
      .toEqual({ name: 'Peter', title: 'Content Marketing Specialist' });
    // A stored title wins even if the name still carries a dash.
    expect(agentNameParts('Peter — Legacy', 'Content'))
      .toEqual({ name: 'Peter — Legacy', title: 'Content' });
    // Transitional row: duplicated suffix equal to the stored
    // title is dropped, never shown twice.
    expect(agentNameParts('Hanah - Chief Agent', 'Chief Agent'))
      .toEqual({ name: 'Hanah', title: 'Chief Agent' });
    // No stored title: legacy joined values still split for display.
    expect(agentNameParts('Peter — Content', null))
      .toEqual({ name: 'Peter', title: 'Content' });
    expect(agentNameParts('Peter', '  '))
      .toEqual({ name: 'Peter', title: null });
    expect(agentNameParts(null, 'Content'))
      .toEqual({ name: null, title: 'Content' });
  });

  it('chat labels show the short name, never the title', () => {
    expect(memberLabelList([
      member('a1', 'muse-hanah', 'Hanah — Chief Agent'),
      member('a2', 'muse-peter', 'Peter — Content'),
    ])).toEqual(['Hanah', 'Peter']);
    expect(personLabel(
      { handle: 'muse-peter', displayName: 'Peter — Content' },
    )).toBe('Peter');
  });

  it('personLabel trims and handles duplicates', () => {
    expect(personLabel({ handle: 'muse-hanah', displayName: ' Hanah ' })).toBe('Hanah');
    expect(personLabel({ handle: 'muse-hanah', displayName: 'Hanah' }, ['hanah']))
      .toBe('@muse-hanah');
    expect(personLabel({ handle: 'muse-hanah', displayName: null })).toBe('@muse-hanah');
  });

  it('DM participant sees the counterpart name + title subline', () => {
    const members = [
      member('a1', 'muse-hanah', 'Hanah', 'Chief Agent'),
      member('a2', 'muse-peter', 'Peter', 'Content Marketing Specialist'),
    ];
    expect(threadNameTitle(members, 'dm', 'a1')).toEqual({
      name: 'Peter',
      title: 'Content Marketing Specialist',
      memberNames: ['Peter'],
    });
    // Observer (Monitor): both names; each title paired with
    // its owner so it cannot be read as the other agent's.
    expect(threadNameTitle(members, 'dm', null)).toEqual({
      name: 'Hanah, Peter',
      title: 'Hanah: Chief Agent · '
        + 'Peter: Content Marketing Specialist',
      memberNames: ['Hanah', 'Peter'],
    });
    // Only one title stored: still labelled with its owner.
    expect(threadNameTitle([
      member('a1', 'muse-hanah', 'Hanah', null),
      member('a2', 'muse-peter', 'Peter', 'Content'),
    ], 'dm', null).title).toBe('Peter: Content');
    // Own id not a member: observer form, never a guessed side.
    expect(threadNameTitle(members, 'dm', 'a9').name)
      .toBe('Hanah, Peter');
  });

  it('group keeps every name and no title line; legacy titles split', () => {
    const members = [
      member('a1', 'muse-hanah', 'Hanah — Chief Agent'),
      member('a2', 'muse-peter', 'Peter', 'Content'),
      member('a3', 'muse-ethan', 'Ethan', null),
    ];
    expect(threadNameTitle(members, 'group', 'a1')).toEqual({
      name: 'Hanah, Peter, Ethan', title: null,
      memberNames: ['Hanah', 'Peter', 'Ethan'],
    });
    expect(threadNameTitle(members.slice(0, 2), 'dm', 'a2'))
      .toEqual({
        name: 'Hanah', title: 'Chief Agent', memberNames: ['Hanah'],
      });
    expect(threadNameTitle([], 'dm', 'a1'))
      .toEqual({ name: '', title: null, memberNames: [] });
  });

  it('human principal: name label, no fabricated handle (ADR-0033)', () => {
    const human = {
      principal: {
        kind: 'human' as const, id: 'u1', agentId: null,
        userId: 'u1', handle: null, displayName: 'Anh Trần',
        title: null,
      },
      agentId: null, agentHandle: null, userId: 'u1',
      agentDisplayName: null, agentTitle: null,
    };
    const agent = {
      principal: {
        kind: 'agent' as const, id: 'a1', agentId: 'a1',
        userId: null, handle: 'muse-hanah', displayName: 'Hanah',
        title: 'Chief Agent',
      },
      agentId: 'a1', agentHandle: 'muse-hanah', userId: null,
      agentDisplayName: 'Hanah', agentTitle: 'Chief Agent',
    };
    expect(memberLabelList([human, agent]))
      .toEqual(['Anh Trần', 'Hanah']);
    // Human DM participant sees the agent counterpart only.
    expect(threadNameTitle([human, agent], 'dm', null, 'u1'))
      .toEqual({
        name: 'Hanah', title: 'Chief Agent',
        memberNames: ['Hanah'],
      });
    expect(senderLabel({
      sender: human.principal, senderAgentId: null,
      senderHandle: null, senderUserId: 'u1',
      senderDisplayName: 'Anh Trần',
    }, [human, agent])).toBe('Anh Trần');
    // No projected name (admin strip / unset): generic label,
    // never `@null` or a fabricated handle.
    const unnamed = {
      ...human,
      principal: { ...human.principal, displayName: null },
    };
    expect(memberLabelList([unnamed])).toEqual(['Người dùng']);
    expect(senderLabel({
      senderAgentId: null, senderHandle: null,
      senderUserId: 'u9', senderDisplayName: null,
    }, [agent])).toBe('Người dùng');
  });
});
