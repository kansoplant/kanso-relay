// Contract test against a local strict HTTP stub of Kanso Pool.
// The stub rejects any request with missing/extra fields, non-UUID
// requestId, or out-of-enum outcome/failureCode, mirroring the real
// Pool validation Codex reported. No Orca terminal is ever opened.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { createPoolClient, isUuid } from '../src/pool-client.mjs';

const FAIL_CODES = new Set([
  'quota_exhausted',
  'auth_failed',
  'provider_unavailable',
  'rate_limit_probe_failed',
  'terminal_launch_failed',
  'terminal_exited_early',
]);
const OUTCOMES = new Set([
  'completed',
  'operator_stopped',
  'adapter_shutdown',
  'launch_failed',
]);

function strictKeys(body, expected) {
  const actual = Object.keys(body ?? {}).sort();
  const want = [...expected].sort();
  return JSON.stringify(actual) === JSON.stringify(want);
}

async function startStub() {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ method: req.method, url: req.url, body });
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      const bad = (why) => send(400, { error: { code: 'STRICT_REJECT', why } });
      if (req.headers.authorization !== 'Bearer stub-token') return bad('auth');
      const leaseMutation = (fields, check) => {
        if (!strictKeys(body, fields)) return bad('fields');
        if (!isUuid(body.requestId)) return bad('requestId');
        if (body.leaseToken !== 'lease-secret') return bad('leaseToken');
        if (check && !check()) return bad('enum');
        return send(200, { ok: true, renewAfterSeconds: 45 });
      };
      if (req.method === 'GET' && req.url === '/api/v1/health') {
        return send(200, { ok: true, schemaVersion: 2 });
      }
      if (req.method === 'POST' && req.url === '/api/v1/refresh') {
        if (!strictKeys(body, [])) return bad('fields');
        return send(200, { ok: true });
      }
      if (req.method === 'GET' && req.url === '/api/v1/profiles/tk5') {
        return send(200, { profile: 'tk5', status: 'auth_required' });
      }
      if (req.method === 'POST' && req.url === '/api/v1/leases/acquire') {
        if (
          !strictKeys(body, [
            'consumerId',
            'requestId',
            'purpose',
            'excludeProfiles',
            'ttlSeconds',
          ])
        ) {
          return bad('fields');
        }
        if (!isUuid(body.requestId)) return bad('requestId');
        if (body.excludeProfiles.includes('tk5')) {
          return send(409, {
            error: { code: 'NO_ELIGIBLE_PROFILE', message: 'raw detail' },
          });
        }
        return send(200, {
          leaseId: 'lease-1',
          leaseToken: 'lease-secret',
          profile: 'tk5',
          launcherProfile: 5,
          renewAfterSeconds: 60,
        });
      }
      if (req.url === '/api/v1/leases/lease-1/activate') {
        return leaseMutation(['requestId', 'leaseToken', 'terminalRef']);
      }
      if (req.url === '/api/v1/leases/lease-1/renew') {
        return leaseMutation(['requestId', 'leaseToken', 'ttlSeconds']);
      }
      if (req.url === '/api/v1/leases/lease-1/release') {
        return leaseMutation(['requestId', 'leaseToken', 'outcome'], () =>
          OUTCOMES.has(body.outcome),
        );
      }
      if (req.url === '/api/v1/leases/lease-1/fail') {
        return leaseMutation(['requestId', 'leaseToken', 'failureCode'], () =>
          FAIL_CODES.has(body.failureCode),
        );
      }
      return send(404, { error: { code: 'NOT_FOUND' } });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test('contract: full lease lifecycle passes strict Pool stub', async (t) => {
  const { server, seen, baseUrl } = await startStub();
  t.after(() => server.close());
  const pool = createPoolClient({ baseUrl, token: 'stub-token' });

  assert.deepEqual(await pool.health(), { ok: true, schemaVersion: 2 });
  const lease = await pool.acquire({
    consumerId: 'orca-wake',
    purpose: 'relay-wake',
    excludeProfiles: [],
    ttlSeconds: 120,
  });
  assert.equal(lease.profile, 'tk5');
  await pool.activate({ ...lease, terminalRef: 'term-1' });
  await pool.refresh();
  assert.deepEqual(await pool.profile('tk5'), {
    profile: 'tk5',
    status: 'auth_required',
    leaseId: null,
    leasePhase: null,
  });
  const renewed = await pool.renew({ ...lease, ttlSeconds: 120 });
  assert.equal(renewed.renewAfterSeconds, 45);
  // auth_required must be reported as auth_failed, never raw.
  await pool.fail({ ...lease, failureCode: 'auth_required' });
  await pool.release({ ...lease, outcome: 'adapter_shutdown' });

  const mutations = seen.filter((r) => r.body.requestId !== undefined);
  assert.equal(mutations.length, 5);
  for (const mutation of mutations) assert.ok(isUuid(mutation.body.requestId));
  assert.equal(
    seen.find((r) => r.url.endsWith('/fail')).body.failureCode,
    'auth_failed',
  );
});

test('contract: NO_ELIGIBLE_PROFILE 409 maps bounded, body never leaks', async (t) => {
  const { server, baseUrl } = await startStub();
  t.after(() => server.close());
  const pool = createPoolClient({ baseUrl, token: 'stub-token' });
  await assert.rejects(
    pool.acquire({
      consumerId: 'orca-wake',
      purpose: 'relay-wake',
      excludeProfiles: ['tk5'],
      ttlSeconds: 120,
    }),
    (err) =>
      err.code === 'no_eligible_profile' && !err.message.includes('raw detail'),
  );
});
