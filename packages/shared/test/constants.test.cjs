/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
/**
 * Tests for shared constants — values must match the approved storage
 * policy and the verified PoC numbers. Run with `pnpm test` in this
 * package (builds first, then runs Node's built-in test runner).
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  MESSAGE_TTL_UNACKED_DAYS,
  MESSAGE_TTL_ACKED_HOURS,
  DEAD_LETTER_TTL_DAYS,
  AUDIT_LOG_TTL_DAYS,
  BACKUP_RETENTION_DAYS,
  CLAIM_LEASE_SECONDS,
  MAX_QUEUE_ATTEMPTS,
  HOOK_POLL_INTERVAL_SECONDS,
  AGENT_TOKEN_PREFIX,
  KEY_ROTATION_DAYS,
  MAX_MESSAGE_BYTES,
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  MAX_CLAIM_LIMIT,
  MCP_TOOL_NAMES,
} = require('../dist/index.js');

test('retention TTLs match the approved storage policy', () => {
  assert.equal(MESSAGE_TTL_UNACKED_DAYS, 7);
  assert.equal(MESSAGE_TTL_ACKED_HOURS, 24);
  assert.equal(DEAD_LETTER_TTL_DAYS, 14);
  assert.equal(AUDIT_LOG_TTL_DAYS, 30);
  assert.equal(BACKUP_RETENTION_DAYS, 7);
});

test('queue/lease/retry constants match the verified PoC values', () => {
  assert.equal(CLAIM_LEASE_SECONDS, 300);
  assert.equal(MAX_QUEUE_ATTEMPTS, 5);
  assert.equal(HOOK_POLL_INTERVAL_SECONDS, 10);
});

test('token prefix and key rotation', () => {
  assert.equal(AGENT_TOKEN_PREFIX, 'kr_');
  assert.equal(KEY_ROTATION_DAYS, 90);
});

test('API limits', () => {
  assert.equal(MAX_MESSAGE_BYTES, 256 * 1024);
  assert.equal(DEFAULT_PAGE_LIMIT, 50);
  assert.equal(MAX_PAGE_LIMIT, 100);
  assert.equal(MAX_CLAIM_LIMIT, 100);
});

test('MCP tool names are the 11 contracted tools (ADR-0032 + decision card)', () => {
  assert.deepEqual(
    [...MCP_TOOL_NAMES],
    [
      'whoami',
      'send_message',
      'inbox',
      'claim_messages',
      'renew_lease',
      'ack',
      'get_thread',
      'list_peers',
      'list_threads',
      'resolve_decision',
      'report_disposition',
    ],
  );
});
