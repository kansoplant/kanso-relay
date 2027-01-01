'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  evaluateWindowsAcl, evaluatePathFacts, validateWindowsComponent,
  sameWindowsPath, WindowsPathInspector, guardPath, fsyncDirectory,
  SID_EVERYONE, SID_BUILTIN_USERS, SID_AUTHENTICATED_USERS, SID_SYSTEM,
} = require('../dist/platform');

const OWNER = 'S-1-5-21-1000';
const policy = { ownerSid: OWNER, allowSystem: false };

function acl(aces, extra = {}) {
  return { protectedDacl: true, ownerSid: OWNER, aces, ...extra };
}
const allow = (sid, rights = 'full') => ({ sid, type: 'allow', rights });

test('windows ACL: owner-only protected DACL passes', () => {
  assert.equal(evaluateWindowsAcl(acl([allow(OWNER)]), policy), null);
  assert.equal(
    evaluateWindowsAcl(acl([allow(OWNER), allow(SID_SYSTEM)]),
      { ownerSid: OWNER, allowSystem: true }),
    null,
  );
});

test('windows ACL: broad or foreign grants fail closed', () => {
  for (const sid of [SID_EVERYONE, SID_BUILTIN_USERS, SID_AUTHENTICATED_USERS, SID_SYSTEM, 'S-1-5-21-2000']) {
    assert.notEqual(evaluateWindowsAcl(acl([allow(OWNER), allow(sid)]), policy), null, sid);
  }
  assert.equal(evaluateWindowsAcl(acl([allow(OWNER)], { protectedDacl: false }), policy),
    'acl_not_protected');
  assert.equal(evaluateWindowsAcl(acl([allow(OWNER)], { ownerSid: 'S-1-5-21-9' }), policy),
    'acl_owner_mismatch');
  assert.equal(evaluateWindowsAcl(null, policy), 'acl_unavailable');
  assert.notEqual(
    evaluateWindowsAcl(acl([{ sid: OWNER, type: 'deny', rights: 'write' }]), policy),
    null,
  );
});

test('reparse and hardlink facts fail closed', () => {
  const base = {
    exists: true, kind: 'file', isReparse: false, reparseTag: 0,
    hardLinkCount: 1, identity: 'vol:1', acl: null, mode: null,
  };
  assert.equal(evaluatePathFacts(base, 'file'), null);
  assert.equal(evaluatePathFacts({ ...base, isReparse: true }, 'file'), 'reparse_point');
  assert.equal(
    evaluatePathFacts({ ...base, reparseTag: 0xa0000003 }, 'file'), 'reparse_point');
  assert.equal(evaluatePathFacts({ ...base, hardLinkCount: 2 }, 'file'), 'hardlink_count');
  assert.equal(evaluatePathFacts({ ...base, kind: 'directory' }, 'file'),
    'path_kind_mismatch');
  assert.equal(
    evaluatePathFacts({ ...base, exists: false, kind: 'missing' }, 'file'),
    'path_missing');
});

test('windows component validation rejects ADS and reserved names', () => {
  assert.equal(validateWindowsComponent('journal-000001.seg'), null);
  assert.equal(validateWindowsComponent('journal.seg:hidden'), 'alternate_data_stream');
  assert.equal(validateWindowsComponent('CON'), 'reserved_name');
  assert.equal(validateWindowsComponent('nul.txt'), 'reserved_name');
  assert.equal(validateWindowsComponent('name.'), 'name_trailing_dot_or_space');
  assert.equal(validateWindowsComponent('..'), 'dot_component');
});

test('windows paths compare case-insensitively', () => {
  assert.equal(sameWindowsPath('C:\\Data\\Journal', 'c:/data/journal/'), true);
  assert.equal(sameWindowsPath('C:\\Data\\Journal', 'C:\\Data\\Other'), false);
});

test('windows inspector without native binding fails closed', () => {
  const inspector = new WindowsPathInspector(null);
  assert.throws(
    () => inspector.inspect('C:\\data\\journal'),
    (e) => e.code === 'windows_native_inspector_unavailable',
  );
});

test('guardPath applies windows policy through an injected inspector', () => {
  const facts = {
    exists: true, kind: 'directory', isReparse: false, reparseTag: 0,
    hardLinkCount: 1, identity: 'vol:7', mode: null,
    acl: acl([allow(OWNER), allow(SID_EVERYONE, 'read')]),
  };
  const inspector = { inspect: () => facts };
  assert.throws(
    () => guardPath(inspector, 'C:\\data\\journal', 'directory',
      { platform: 'windows', aclPolicy: policy }),
    (e) => e.code === 'acl_broad_grant',
  );
  facts.acl = acl([allow(OWNER)]);
  assert.equal(
    guardPath(inspector, 'C:\\data\\journal', 'directory',
      { platform: 'windows', aclPolicy: policy }).identity,
    'vol:7',
  );
  assert.throws(
    () => guardPath(inspector, 'C:\\data\\journal:ads', 'directory',
      { platform: 'windows', aclPolicy: policy }),
    (e) => e.code === 'alternate_data_stream',
  );
});

test('fsyncDirectory: win32 is a no-op, posix still fsyncs', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  // A missing directory proves win32 never opens the path (directory
  // fsync would EPERM on Windows; namespace persistence is not
  // claimed there), while posix still attempts the real fsync.
  const missing = path.join(os.tmpdir(), 'kanso-no-such-dir-fsync');
  fs.rmSync(missing, { recursive: true, force: true });
  assert.doesNotThrow(() => fsyncDirectory(missing, 'win32'));
  // The posix branch performs a real directory open+fsync,
  // which is exactly the syscall that EPERMs on a Windows
  // host; forcing it there to cover the branch would fail
  // for host reasons, not policy reasons. Exercise it only
  // on a POSIX host, where the syscall is valid.
  if (process.platform === 'win32') return;
  assert.throws(() => fsyncDirectory(missing, 'linux'));
  assert.doesNotThrow(() => fsyncDirectory(os.tmpdir(), 'linux'));
});
