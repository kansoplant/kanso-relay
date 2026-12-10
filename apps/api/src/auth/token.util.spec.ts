import { createHash } from 'node:crypto';
import {
  agentTokenPrefix,
  extractBearerToken,
  generateAgentToken,
  hashAgentToken,
} from './token.util';

describe('token.util', () => {
  it('generates a token with kr_ prefix + 32 random bytes (hex)', () => {
    const token = generateAgentToken();
    expect(token.startsWith('kr_')).toBe(true);
    expect(token).toHaveLength(3 + 64);
    expect(token.slice(3)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('generates unique tokens', () => {
    const seen = new Set(Array.from({ length: 100 }, () => generateAgentToken()));
    expect(seen.size).toBe(100);
  });

  it('hashes deterministically with SHA-256 hex', () => {
    const token = 'kr_abcdef0123456789';
    expect(hashAgentToken(token)).toBe(
      createHash('sha256').update(token, 'utf8').digest('hex'),
    );
    expect(hashAgentToken(token)).toHaveLength(64);
    expect(hashAgentToken(token)).not.toContain('kr_');
  });

  it('derives the public prefix (kr_ + 4 chars)', () => {
    expect(agentTokenPrefix('kr_9f2c7a1b4e8d')).toBe('kr_9f2c');
  });

  it('extracts the Bearer token from the Authorization header', () => {
    expect(extractBearerToken('Bearer kr_abc123')).toBe('kr_abc123');
    expect(extractBearerToken('bearer kr_abc123')).toBeNull();
    expect(extractBearerToken('Bearer    kr_abc123  ')).toBe('kr_abc123');
    expect(extractBearerToken('Bearer ')).toBeNull();
    expect(extractBearerToken(undefined)).toBeNull();
    expect(extractBearerToken('Basic abc')).toBeNull();
  });
});
