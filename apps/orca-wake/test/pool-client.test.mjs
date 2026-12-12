import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createPoolClient,
  validateProfilePair,
  boundedFailCode,
  PoolError,
} from '../src/pool-client.mjs';

const TOKEN = 'pool-secret-token-value';

function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return handler(url, options);
  };
  return { calls, fetchImpl };
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test('validateProfilePair accepts tk3/3 and rejects mismatch/non-integer/malicious', () => {
  assert.equal(validateProfilePair('tk3', 3), 3);
  assert.equal(validateProfilePair('tk14', 14), 14);
  for (const [profile, launcher] of [
    ['tk3', 4],
    ['tk3', 3.5],
    ['tk3', '3'],
    ['tk3', 0],
    ['tk3', -1],
    ['tk0', 0],
    ['tk03', 3],
    ['tk3; rm -rf /', 3],
    ['TK3', 3],
    ['tk', 1],
    [null, 3],
    ['tk3', null],
  ]) {
    assert.throws(
      () => validateProfilePair(profile, launcher),
      (err) => err instanceof PoolError,
      `${profile}/${launcher} must fail closed`,
    );
  }
});

test('boundedFailCode collapses unknown codes', () => {
  assert.equal(boundedFailCode('quota_exhausted'), 'quota_exhausted');
  assert.equal(boundedFailCode('raw provider body with secrets'), 'adapter_error');
  assert.equal(boundedFailCode(undefined), 'adapter_error');
});

test('acquire sends bounded request and validates the lease', async () => {
  const { calls, fetchImpl } = fakeFetch(async () =>
    jsonResponse(200, {
      leaseId: 'lease-1',
      leaseToken: 'lease-secret',
      profile: 'tk3',
      launcherProfile: 3,
      renewAfterSeconds: 60,
      expiresAt: '2026-12-12T15:00:00.000Z',
    }),
  );
  const pool = createPoolClient({
    baseUrl: 'http://127.0.0.1:4273',
    token: TOKEN,
    fetchImpl,
  });
  const lease = await pool.acquire({
    consumerId: 'orca-wake',
    requestId: 'req-uuid',
    purpose: 'relay-wake',
    excludeProfiles: ['tk1'],
    ttlSeconds: 120,
  });
  assert.equal(lease.profile, 'tk3');
  assert.equal(lease.launcherProfile, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:4273/api/v1/leases/acquire');
  assert.equal(calls[0].options.headers.authorization, `Bearer ${TOKEN}`);
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body, {
    consumerId: 'orca-wake',
    requestId: 'req-uuid',
    purpose: 'relay-wake',
    excludeProfiles: ['tk1'],
    ttlSeconds: 120,
  });
});

test('acquire rejects malicious profile/launcher from Pool', async () => {
  for (const payload of [
    { leaseId: 'l', leaseToken: 't', profile: 'tk3;evil', launcherProfile: 3 },
    { leaseId: 'l', leaseToken: 't', profile: 'tk3', launcherProfile: 4 },
    { leaseId: 'l', leaseToken: 't', profile: 'tk3', launcherProfile: '3;evil' },
    { profile: 'tk3', launcherProfile: 3 },
  ]) {
    const { fetchImpl } = fakeFetch(async () => jsonResponse(200, payload));
    const pool = createPoolClient({
      baseUrl: 'http://127.0.0.1:4273',
      token: TOKEN,
      fetchImpl,
    });
    await assert.rejects(
      pool.acquire({
        consumerId: 'orca-wake',
        requestId: 'r',
        purpose: 'relay-wake',
        excludeProfiles: [],
        ttlSeconds: 120,
      }),
      (err) => err instanceof PoolError,
    );
  }
});

test('pool errors are bounded and never carry token or raw body', async () => {
  const { fetchImpl } = fakeFetch(async () =>
    jsonResponse(422, { error: `raw provider body ${TOKEN}` }),
  );
  const pool = createPoolClient({
    baseUrl: 'http://127.0.0.1:4273',
    token: TOKEN,
    fetchImpl,
  });
  await assert.rejects(
    pool.acquire({
      consumerId: 'orca-wake',
      requestId: 'r',
      purpose: 'relay-wake',
      excludeProfiles: [],
      ttlSeconds: 120,
    }),
    (err) => {
      assert.equal(err.code, 'no_eligible_profile');
      assert.ok(!err.message.includes(TOKEN));
      assert.ok(!err.message.includes('raw provider'));
      return true;
    },
  );
});

test('pool unreachable maps to bounded code', async () => {
  const pool = createPoolClient({
    baseUrl: 'http://127.0.0.1:4273',
    token: TOKEN,
    fetchImpl: async () => {
      throw new Error(`connect ECONNREFUSED ${TOKEN}`);
    },
  });
  await assert.rejects(pool.health(), (err) => {
    assert.equal(err.code, 'pool_unreachable');
    assert.ok(!err.message.includes(TOKEN));
    return true;
  });
});

test('renew surfaces quota_exhausted/auth_required as bounded codes only', async () => {
  for (const status of ['quota_exhausted', 'auth_required']) {
    const { fetchImpl } = fakeFetch(async () =>
      jsonResponse(200, { status, detail: `raw ${TOKEN}` }),
    );
    const pool = createPoolClient({
      baseUrl: 'http://127.0.0.1:4273',
      token: TOKEN,
      fetchImpl,
    });
    await assert.rejects(
      pool.renew({ leaseId: 'l1', leaseToken: 'lt', ttlSeconds: 120 }),
      (err) => err.code === status && !err.message.includes(TOKEN),
    );
  }
});

test('activate/renew/release/fail hit lease endpoints with bounded reasons', async () => {
  const { calls, fetchImpl } = fakeFetch(async () =>
    jsonResponse(200, { renewAfterSeconds: 45 }),
  );
  const pool = createPoolClient({
    baseUrl: 'http://127.0.0.1:4273/',
    token: TOKEN,
    fetchImpl,
  });
  await pool.activate({ leaseId: 'l1', leaseToken: 'lt', terminalRef: 'term-1' });
  const renewed = await pool.renew({ leaseId: 'l1', leaseToken: 'lt', ttlSeconds: 120 });
  assert.equal(renewed.renewAfterSeconds, 45);
  await pool.release({ leaseId: 'l1', leaseToken: 'lt', reason: 'adapter_shutdown' });
  await pool.fail({ leaseId: 'l1', leaseToken: 'lt', code: 'evil raw code' });
  assert.deepEqual(
    calls.map((c) => c.url),
    [
      'http://127.0.0.1:4273/api/v1/leases/l1/activate',
      'http://127.0.0.1:4273/api/v1/leases/l1/renew',
      'http://127.0.0.1:4273/api/v1/leases/l1/release',
      'http://127.0.0.1:4273/api/v1/leases/l1/fail',
    ],
  );
  assert.equal(JSON.parse(calls[3].options.body).code, 'adapter_error');
});
