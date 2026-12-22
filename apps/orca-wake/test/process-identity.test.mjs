import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { observeProcessIdentity } from '../src/process-identity.mjs';

test('process identity is independently OS-observed and stable', () => {
  const first = observeProcessIdentity(process.pid);
  const second = observeProcessIdentity(process.pid);
  assert.equal(typeof first, 'string');
  assert.match(first, new RegExp(`^${process.pid}:`));
  assert.equal(second, first);
  assert.equal(observeProcessIdentity(-1), null);
});

test('a dead PID returns null without forwarding child stderr', () => {
  const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(dead.status, 0);
  const url = new URL('../src/process-identity.mjs', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { observeProcessIdentity } from ${JSON.stringify(url)}; console.log(observeProcessIdentity(${dead.pid}));`],
  { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), 'null');
  assert.equal(result.stderr, '');
});

test('Windows Stop runner survives a stale PID on the first invocation',
  { skip: process.platform !== 'win32' }, t => {
    const dir = mkdtempSync(join(tmpdir(), 'pid-runner-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dead = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
    const url = new URL('../src/process-identity.mjs', import.meta.url).href;
    const script = `import { observeProcessIdentity } from ${JSON.stringify(url)}; ` +
      `console.log(observeProcessIdentity(${dead.pid})); console.log(typeof observeProcessIdentity(process.pid));`;
    const entry = join(dir, 'probe.mjs');
    writeFileSync(entry, script);
    const quote = value => "'" + value.replaceAll("'", "''") + "'";
    const out = join(dir, 'out.log'), err = join(dir, 'err.log');
    const command = "$ErrorActionPreference='Stop'; & " + quote(process.execPath) +
      ' ' + quote(entry) + ' 1>> ' + quote(out) + ' 2>> ' + quote(err) +
      "; if ($LASTEXITCODE -ne 0) { exit 1 }; Write-Output 'runner-survived'";
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
      { encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /runner-survived/);
    const bytes = readFileSync(out);
    const output = bytes.includes(0) ? bytes.toString('utf16le') : bytes.toString('utf8');
    assert.match(output, /null\r?\nstring/);
    assert.equal(readFileSync(err).length, 0);
  });
