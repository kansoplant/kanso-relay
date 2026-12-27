import { canSendInThread, ThreadSendFacts } from './thread-send-policy';

const base: ThreadSendFacts = {
  senderKind: 'human',
  recipientKind: 'agent',
  sameTenant: true,
  bothMembers: true,
  recipientActive: true,
  senderActive: true,
};

describe('thread send policy (Owner 2026-12-27)', () => {
  it('human member may send to agent member in the same thread', () => {
    expect(canSendInThread(base)).toBe(true);
  });

  it('agent member may reply to human member in the same thread', () => {
    expect(canSendInThread({
      ...base, senderKind: 'agent', recipientKind: 'human',
    })).toBe(true);
  });

  it('human member may send to human member in the same thread', () => {
    expect(canSendInThread({ ...base, recipientKind: 'human' })).toBe(true);
  });

  it('off-thread mixed send is denied both ways', () => {
    expect(canSendInThread({ ...base, bothMembers: false })).toBe(false);
    expect(canSendInThread({
      ...base, senderKind: 'agent', recipientKind: 'human', bothMembers: false,
    })).toBe(false);
  });

  it('agent may not create a thread with a human; human may create', () => {
    expect(canSendInThread({
      ...base, senderKind: 'agent', recipientKind: 'human',
      bothMembers: false, creating: true,
    })).toBe(false);
    expect(canSendInThread({
      ...base, bothMembers: false, creating: true,
    })).toBe(true);
  });

  it('cross-tenant, inactive sender/recipient are denied', () => {
    expect(canSendInThread({ ...base, sameTenant: false })).toBe(false);
    expect(canSendInThread({ ...base, senderActive: false })).toBe(false);
    expect(canSendInThread({ ...base, recipientActive: false })).toBe(false);
  });

  it('agent-agent still requires membership and allowlist', () => {
    const agentAgent = {
      ...base, senderKind: 'agent' as const, recipientKind: 'agent' as const,
    };
    expect(canSendInThread({ ...agentAgent, allowlistAllows: true })).toBe(true);
    expect(canSendInThread({ ...agentAgent, allowlistAllows: false })).toBe(false);
    expect(canSendInThread({ ...agentAgent })).toBe(false);
    expect(canSendInThread({
      ...agentAgent, bothMembers: false, allowlistAllows: true,
    })).toBe(false);
  });
});
