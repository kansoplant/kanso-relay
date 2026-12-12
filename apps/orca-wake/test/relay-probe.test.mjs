// WP-A tests — stub fetchImpl only, no real network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ProbeError, probePending } from '../src/relay-probe.mjs';

const TOKEN = 'test-token-must-never-leak';
const RELAY_URL = 'https://relay.example.test';

const ENTRY = {
  id: 'entry-1',
  messageId: 'message-1',
  recipientAgentId: 'agent-1',
  recipientHandle: 'codex-coordinator-ks-relay',
  status: 'pending',
  batchId: null,
  claimedBy: null,
  claimedAt: null,
  leasedUntil: null,
  attemptCount: 2,
  renewalCount: 0,
  nextRetryAt: null,
  ackedAt: null,
  createdAt: '2026-12-12T07:00:00.000Z',
  // Must be dropped even if a response ever carries content:
  text: 'message content that must never be copied',
};

const EXPECTED_ENTRY = {
  entryId: 'entry-1',
  messageId: 'message-1',
  recipientHandle: 'codex-coordinator-ks-relay',
  pendingSince: '2026-12-12T07:00:00.000Z',
  attemptCount: 2,
};

function jsonResponse(payload, { status = 200 } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

/** Stub fetch that records calls and returns the given response. */
function stubFetch(response) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return response;
  };
  return { calls, fetchImpl };
}

test('no pending messages -> empty entries, correct request', async () => {
  const { calls, fetchImpl } = stubFetch(
    jsonResponse({ data: [], total: 0, limit: 50, offset: 0 }),
  );

  const result = await probePending({ relayUrl: RELAY_URL, token: TOKEN, fetchImpl });

  assert.deepEqual(result, { entries: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${RELAY_URL}/queue?status=pending&limit=50`);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
  assert.ok(calls[0].options.headers['User-Agent']);
});

test('one message -> maps exactly the 5 metadata fields, drops text and extras', async () => {
  const { fetchImpl } = stubFetch(
    jsonResponse({ data: [ENTRY], total: 1, limit: 50, offset: 0 }),
  );

  const result = await probePending({ relayUrl: RELAY_URL, token: TOKEN, fetchImpl });

  assert.deepEqual(result, { entries: [EXPECTED_ENTRY] });
  assert.deepEqual(
    Object.keys(result.entries[0]).sort(),
    ['attemptCount', 'entryId', 'messageId', 'pendingSince', 'recipientHandle'],
  );
  assert.ok(!('text' in result.entries[0]));
});

test('bare array response is tolerated', async () => {
  const { fetchImpl } = stubFetch(jsonResponse([ENTRY]));

  const result = await probePending({ relayUrl: RELAY_URL, token: TOKEN, fetchImpl, limit: 5 });

  assert.deepEqual(result, { entries: [EXPECTED_ENTRY] });
});

test('custom limit is sent as query parameter', async () => {
  const { calls, fetchImpl } = stubFetch(jsonResponse({ data: [], total: 0, limit: 5, offset: 0 }));

  await probePending({ relayUrl: RELAY_URL, token: TOKEN, fetchImpl, limit: 5 });

  assert.equal(calls[0].url, `${RELAY_URL}/queue?status=pending&limit=5`);
});

test('trailing slash on relayUrl is normalised', async () => {
  const { calls, fetchImpl } = stubFetch(jsonResponse({ data: [], total: 0, limit: 50, offset: 0 }));

  await probePending({ relayUrl: `${RELAY_URL}/`, token: TOKEN, fetchImpl });
  await probePending({ relayUrl: `${RELAY_URL}///`, token: TOKEN, fetchImpl });

  assert.equal(calls[0].url, `${RELAY_URL}/queue?status=pending&limit=50`);
  assert.equal(calls[1].url, `${RELAY_URL}/queue?status=pending&limit=50`);
});

test('HTTP 401 -> ProbeError http, message has status only, no token, no body', async () => {
  let bodyRead = false;
  const response = {
    ok: false,
    status: 401,
    json: async () => {
      bodyRead = true;
      return { error: `unauthorized for ${TOKEN}`, text: 'secret body' };
    },
    text: async () => {
      bodyRead = true;
      return `secret body ${TOKEN}`;
    },
  };
  const { fetchImpl } = stubFetch(response);

  await assert.rejects(
    probePending({ relayUrl: RELAY_URL, token: TOKEN, fetchImpl }),
    (err) => {
      assert.ok(err instanceof ProbeError);
      assert.equal(err.code, 'http');
      assert.match(err.message, /401/);
      assert.ok(!err.message.includes(TOKEN));
      assert.ok(!err.message.includes('secret body'));
      return true;
    },
  );
  assert.equal(bodyRead, false);
});

test('network throw -> ProbeError network, original message not propagated', async () => {
  const fetchImpl = async () => {
    throw new Error(`connect failed using ${TOKEN}`);
  };

  await assert.rejects(
    probePending({ relayUrl: RELAY_URL, token: TOKEN, fetchImpl }),
    (err) => {
      assert.ok(err instanceof ProbeError);
      assert.equal(err.code, 'network');
      assert.ok(!err.message.includes(TOKEN));
      return true;
    },
  );
});

test('malformed JSON -> ProbeError parse, no token/body in message', async () => {
  const response = {
    ok: true,
    status: 200,
    json: async () => {
      throw new SyntaxError(`Unexpected token in body with ${TOKEN}`);
    },
  };
  const { fetchImpl } = stubFetch(response);

  await assert.rejects(
    probePending({ relayUrl: RELAY_URL, token: TOKEN, fetchImpl }),
    (err) => {
      assert.ok(err instanceof ProbeError);
      assert.equal(err.code, 'parse');
      assert.ok(!err.message.includes(TOKEN));
      return true;
    },
  );
});

test('unexpected response shape -> ProbeError parse', async () => {
  const { fetchImpl } = stubFetch(jsonResponse({ entries: [ENTRY] }));

  await assert.rejects(
    probePending({ relayUrl: RELAY_URL, token: TOKEN, fetchImpl }),
    (err) => err instanceof ProbeError && err.code === 'parse',
  );
});

test('missing relayUrl/token -> TypeError (programming error, not ProbeError)', async () => {
  const { fetchImpl } = stubFetch(jsonResponse({ data: [] }));

  await assert.rejects(probePending({ token: TOKEN, fetchImpl }), TypeError);
  await assert.rejects(probePending({ relayUrl: RELAY_URL, fetchImpl }), TypeError);
  await assert.rejects(probePending({ relayUrl: '', token: TOKEN, fetchImpl }), TypeError);
  await assert.rejects(probePending({ relayUrl: RELAY_URL, token: '', fetchImpl }), TypeError);
  await assert.rejects(probePending(), TypeError);
});
