import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { findDuplicateKeys } from './check-compose-duplicates.mjs';

test('detects duplicate environment blocks in one service', () => {
  const duplicates = findDuplicateKeys(`
services:
  api:
    environment:
      PORT: "3000"
    ports:
      - "3000:3000"
    environment:
      ASSET_STORAGE_DIR: /data/assets
`, 'fixture.yml');
  assert.deepEqual(duplicates.map(({ path, line }) => ({ path, line })), [
    { path: 'services.api.environment', line: 8 },
  ]);
});

test('allows the same key under different services', () => {
  const duplicates = findDuplicateKeys(`
services:
  api:
    environment:
      PORT: "3000"
  web:
    environment:
      VITE_API_URL: /api
`);
  assert.deepEqual(duplicates, []);
});

test('repository Compose files have no duplicate mapping keys', () => {
  for (const file of ['docker-compose.yml', 'docker-compose.trial.yml']) {
    assert.deepEqual(findDuplicateKeys(readFileSync(file, 'utf8'), file), []);
  }
});
