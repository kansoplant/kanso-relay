import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createPoolClient,
  validateProfilePair,
  boundedFailCode,
  boundedReleaseOutcome,
  isUuid,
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

test('validateProfilePair accepts matching tkN profile/launcher pairs', () => {
  for (const n of [1, 3, 5, 8, 9, 10, 11, 14]) {
    assert.equal(validateProfilePair(`tk${n}`, n), n);
  }
  for (const [profile, launcher] of [
    ['tk5', 4],
    ['tk5', 5.5],
    ['tk5', '5'],
    ['tk5', 0],
    ['tk5', -1],
    ['tk9007199254740992', 9007199254740992],
    ['tk9007199254740993', 9007199254740992],
    ['tk0', 0],
    ['tk03', 3],
    ['tk5; rm -rf /', 5],
    ['TK5', 5],
    ['tk', 1],
    [null, 3],
    ['tk5', null],
  ]) {
    assert.throws(
      () => validateProfilePair(profile, launcher),
      (err) => err instanceof PoolError,
      `${profile}/${launcher} must fail closed`,
    );
  }
});

test('boundedFailCode maps to Pool failureCode enum only', () => {
  for (const code of [
    'quota_exhausted',
    'auth_failed',
    'provider_unavailable',
    'rate_limit_probe_failed',
    'terminal_launch_failed',
    'terminal_exited_early',
  ]) {
    assert.equal(boundedFailCode(code), code);
  }
  assert.equal(boundedFailCode('auth_required'), 'auth_failed');
  assert.equal(boundedFailCode('raw provider body with secrets'), 'provider_unavailable');
  assert.equal(boundedFailCode(undefined), 'provider_unavailable');
  assert.equal(boundedFailCode('adapter_shutdown'), 'provider_unavailable');
});

test('boundedReleaseOutcome maps to Pool outcome enum only', () => {
  for (const outcome of ['completed', 'operator_stopped', 'adapter_shutdown', 'launch_failed']) {
    assert.equal(boundedReleaseOutcome(outcome), outcome);
  }
  assert.equal(boundedReleaseOutcome('terminal_launch_failed'), 'launch_failed');
  assert.equal(boundedReleaseOutcome('raw text'), 'completed');
  assert.equal(boundedReleaseOutcome(undefined), 'completed');
});

test('acquire sends bounded request and validates the lease', async () => {
  const { calls, fetchImpl } = fakeFetch(async () =>
    jsonResponse(200, {
      leaseId: 'lease-1',
      leaseToken: 'lease-secret',
      profile: 'tk5',
      launcherProfile: 5,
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
    requestId: '123e4567-e89b-42d3-a456-426614174000',
    purpose: 'relay-wake',
    excludeProfiles: ['tk1'],
    ttlSeconds: 120,
  });
  assert.equal(lease.profile, 'tk5');
  assert.equal(lease.launcherProfile, 5);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:4273/api/v1/leases/acquire');
  assert.equal(calls[0].options.headers.authorization, `Bearer ${TOKEN}`);
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body, {
    consumerId: 'orca-wake',
    requestId: '123e4567-e89b-42d3-a456-426614174000',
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
    jsonResponse(409, {
      error: { code: 'NO_ELIGIBLE_PROFILE', message: `raw provider body ${TOKEN}` },
    }),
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

test('activate/renew/release/fail send UUID requestId + exact field names', async () => {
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
  await pool.release({ leaseId: 'l1', leaseToken: 'lt', outcome: 'adapter_shutdown' });
  await pool.fail({ leaseId: 'l1', leaseToken: 'lt', failureCode: 'auth_required' });
  await pool.fail({ leaseId: 'l1', leaseToken: 'lt', failureCode: 'evil raw code' });
  assert.deepEqual(
    calls.map((c) => c.url),
    [
      'http://127.0.0.1:4273/api/v1/leases/l1/activate',
      'http://127.0.0.1:4273/api/v1/leases/l1/renew',
      'http://127.0.0.1:4273/api/v1/leases/l1/release',
      'http://127.0.0.1:4273/api/v1/leases/l1/fail',
      'http://127.0.0.1:4273/api/v1/leases/l1/fail',
    ],
  );
  const bodies = calls.map((c) => JSON.parse(c.options.body));
  for (const body of bodies) {
    assert.ok(isUuid(body.requestId), `requestId must be UUID: ${body.requestId}`);
    assert.equal(body.leaseToken, 'lt');
  }
  assert.equal(new Set(bodies.map((b) => b.requestId)).size, bodies.length);
  assert.deepEqual(Object.keys(bodies[0]).sort(), ['leaseToken', 'requestId', 'terminalRef']);
  assert.deepEqual(Object.keys(bodies[1]).sort(), ['leaseToken', 'requestId', 'ttlSeconds']);
  assert.deepEqual(Object.keys(bodies[2]).sort(), ['leaseToken', 'outcome', 'requestId']);
  assert.equal(bodies[2].outcome, 'adapter_shutdown');
  assert.deepEqual(Object.keys(bodies[3]).sort(), ['failureCode', 'leaseToken', 'requestId']);
  assert.equal(bodies[3].failureCode, 'auth_failed');
  assert.equal(bodies[4].failureCode, 'provider_unavailable');
});

test('health uses /api/v1/health; refresh and profile hit contract paths', async () => {
  const { calls, fetchImpl } = fakeFetch(async (url) => {
    if (url.endsWith('/api/v1/health')) return jsonResponse(200, { ok: true, schemaVersion: 2 });
    if (url.endsWith('/api/v1/refresh')) return jsonResponse(200, { ok: true });
    if (url.endsWith('/api/v1/profiles/tk3')) {
      return jsonResponse(200, { profile: 'tk3', status: 'quota_exhausted', email: 'x@y.z' });
    }
    return jsonResponse(404, {});
  });
  const pool = createPoolClient({ baseUrl: 'http://127.0.0.1:4273', token: TOKEN, fetchImpl });
  assert.deepEqual(await pool.health(), { ok: true, schemaVersion: 2 });
  await pool.refresh();
  const inspected = await pool.profile('tk3');
  assert.deepEqual(inspected, {
    profile: 'tk3', status: 'quota_exhausted', leaseId: null, leasePhase: null,
  });
  assert.deepEqual(
    calls.map((c) => `${c.options.method} ${c.url}`),
    [
      'GET http://127.0.0.1:4273/api/v1/health',
      'POST http://127.0.0.1:4273/api/v1/refresh',
      'GET http://127.0.0.1:4273/api/v1/profiles/tk3',
    ],
  );
  await assert.rejects(pool.profile('tk3;evil'), (err) => err.code === 'invalid_profile');
});

test('profile exposes only bounded UUID lease identity and live phase', async () => {
  const leaseId = '11111111-1111-4111-8111-111111111111';
  const { fetchImpl } = fakeFetch(async () => jsonResponse(200, {
    profile: {
      status: 'in_use',
      lease: { id: leaseId, phase: 'active' },
      email: 'never surfaced@example.test',
    },
  }));
  const pool = createPoolClient({ baseUrl: 'http://127.0.0.1:4273', token: TOKEN, fetchImpl });
  assert.deepEqual(await pool.profile('tk3'), {
    profile: 'tk3', status: 'in_use', leaseId, leasePhase: 'active',
  });

  const { fetchImpl: malformedFetch } = fakeFetch(async () => jsonResponse(200, {
    status: 'in_use', leaseId: 'not-a-uuid', phase: 'unbounded-phase',
  }));
  const malformedPool = createPoolClient({
    baseUrl: 'http://127.0.0.1:4273', token: TOKEN, fetchImpl: malformedFetch,
  });
  assert.deepEqual(await malformedPool.profile('tk3'), {
    profile: 'tk3', status: 'in_use', leaseId: null, leasePhase: null,
  });
});

test('409 without allowlisted error.code stays bounded pool_conflict, no body leak', async () => {
  const { fetchImpl } = fakeFetch(async () =>
    jsonResponse(409, { error: { code: 'SOMETHING_ELSE', message: `raw ${TOKEN}` } }),
  );
  const pool = createPoolClient({ baseUrl: 'http://127.0.0.1:4273', token: TOKEN, fetchImpl });
  await assert.rejects(
    pool.acquire({
      consumerId: 'orca-wake',
      requestId: '123e4567-e89b-42d3-a456-426614174000',
      purpose: 'relay-wake',
      excludeProfiles: [],
      ttlSeconds: 120,
    }),
    (err) => err.code === 'pool_conflict' && !err.message.includes(TOKEN),
  );
});
