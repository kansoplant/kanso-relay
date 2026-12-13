import assert from 'node:assert/strict';
import test from 'node:test';

import { observeProcessIdentity } from '../src/process-identity.mjs';

test('process identity is independently OS-observed and stable', () => {
  const first = observeProcessIdentity(process.pid);
  const second = observeProcessIdentity(process.pid);
  assert.equal(typeof first, 'string');
  assert.match(first, new RegExp(`^${process.pid}:`));
  assert.equal(second, first);
  assert.equal(observeProcessIdentity(-1), null);
});
