'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
// Durability contract v1 (packet R4) tests. The mock native primitive
// set proves policy/protocol logic on Linux only; it is NOT Windows
// qualification and must never be read as a durability claim.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  WindowsDurabilityBinding, PosixDurabilityBinding,
  defaultDurabilityBinding, classifyDurabilityError,
  classifyDurabilityRecovery, CRASH_RECOVERY_TABLE,
  WINDOWS_NATIVE_PLAN, FORBIDDEN_DURABILITY_MECHANISMS,
  SID_EVERYONE, SID_SYSTEM,
} = require('../dist/index');

const OWNER = 'S-1-5-21-1000';
const policy = { ownerSid: OWNER, allowSystem: false };

function goodFacts(overrides = {}) {
  return {
    exists: true, kind: 'file', isReparse: false, reparseTag: 0,
    hardLinkCount: 1, identity: 'vol:42', mode: null,
    acl: {
      protectedDacl: true, ownerSid: OWNER,
      aces: [{ sid: OWNER, type: 'allow', rights: 'full' }],
    },
    alternateDataStreams: [], finalPath: null,
    ...overrides,
  };
}

/** In-memory mock of the native primitive seam, with fault knobs. */
function mockNative(overrides = {}) {
  const state = {
    factsByPath: new Map(), files: new Map(), locks: new Set(),
    appended: [], flushed: 0, moveError: null, writeError: null,
    lockError: null, created: [],
  };
  const native = {
    inspectByHandle(p) {
      if (state.factsByPath.has(p)) return state.factsByPath.get(p);
      const isDir = !/\.[a-z]+$/i.test(p.split(/[\\/]/).pop());
      return goodFacts({
        kind: isDir ? 'directory' : 'file',
        identity: `id:${p.toLowerCase()}`,
      });
    },
    lockFileEx(p) {
      if (state.lockError) throw state.lockError;
      if (state.locks.has(p)) {
        const e = new Error('lock violation'); e.errno = 33; throw e;
      }
      state.locks.add(p);
      return { release: () => state.locks.delete(p) };
    },
    openAppendWriteThrough() {
      return {
        writeAll(bytes) {
          if (state.writeError) throw state.writeError;
          state.appended.push(Buffer.from(bytes));
        },
        flushFileBuffers() { state.flushed += 1; },
        close() {},
      };
    },
    createProtected(p, kind, pol) {
      state.created.push({ p, kind, pol });
      state.factsByPath.set(p, goodFacts({
        kind, identity: `id:${p.toLowerCase()}`,
      }));
    },
    writeAnchorTmp(p, bytes) { state.files.set(p, Buffer.from(bytes)); },
    flushAnchorTmp() { state.flushed += 1; },
    moveReplace(tmp, final) {
      if (state.moveError) throw state.moveError;
      state.files.set(final, state.files.get(tmp));
      state.files.delete(tmp);
    },
    readAnchor(p) { return state.files.get(p); },
    removeTmp(p) { state.files.delete(p); },
    ...overrides,
  };
  return { native, state };
}

const DIR = 'C:\\state\\journal';
const SEG = 'C:\\state\\journal\\journal-000001.seg';
const ANCHOR_DIR = 'C:\\state\\anchor';
const ANCHOR = 'C:\\state\\anchor\\continuity-anchor.json';

function bindingWith(mock) {
  return new WindowsDurabilityBinding(mock.native, policy);
}

test('windows without native binding fails closed native_unavailable', () => {
  const binding = new WindowsDurabilityBinding(null, policy);
  const caps = binding.capabilities();
  assert.equal(caps.nativeAvailable, false);
  assert.equal(caps.powerLossDurability, 'not_claimed');
  assert.equal(caps.namespacePersistence, 'unqualified');
  for (const op of [
    () => binding.inspectPath(SEG, 'file'),
    () => binding.acquireSingleWriterLock(`${DIR}\\writer.lock`),
    () => binding.openAppend(SEG),
    () => binding.publishAnchor(ANCHOR, Buffer.from('{}'), 'id:x'),
    () => binding.provisionProtectedPath(DIR, 'directory', policy),
  ]) {
    assert.throws(op, (e) => e.code === 'native_unavailable');
  }
  // The factory never links a native binding from JavaScript.
  const win = defaultDurabilityBinding(policy, 'win32');
  assert.equal(win.platform, 'windows');
  assert.equal(win.capabilities().nativeAvailable, false);
  assert.throws(() => win.inspectPath(SEG, 'file'),
    (e) => e.code === 'native_unavailable');
  assert.equal(defaultDurabilityBinding(null, 'linux').platform, 'posix');
});

test('mock native: good facts pass, but power-loss stays not_claimed', () => {
  const mock = mockNative();
  const binding = bindingWith(mock);
  assert.equal(binding.inspectPath(SEG, 'file').identity, `id:${SEG.toLowerCase()}`);
  const caps = binding.capabilities();
  assert.equal(caps.nativeAvailable, true);
  assert.equal(caps.osReleasedSingleWriterLock, true);
  // Linked primitives alone never upgrade the claim; Gate 3 does.
  assert.equal(caps.powerLossDurability, 'not_claimed');
  assert.equal(caps.namespacePersistence, 'unqualified');
});

test('namespace claim only under Gate 3 pin with linked native', () => {
  const mock = mockNative();
  const qualified = new WindowsDurabilityBinding(
    mock.native, policy, true);
  assert.equal(
    qualified.capabilities().namespacePersistence, 'qualified');
  assert.equal(
    qualified.capabilities().powerLossDurability, 'not_claimed');
  const parentIdentity = qualified
    .inspectPath(ANCHOR_DIR, 'directory').identity;
  const result = qualified.publishAnchor(
    ANCHOR, Buffer.from('{"lastSeq":8}'), parentIdentity);
  assert.equal(result.namespacePersistenceClaimed, true);
  // Pin without linked native claims nothing.
  const unlinked = new WindowsDurabilityBinding(null, policy, true);
  assert.equal(
    unlinked.capabilities().namespacePersistence, 'unqualified');
});

test('mock native: ACL sai / reparse / hardlink / ADS all refuse', () => {
  const cases = [
    ['acl_broad_grant', goodFacts({
      acl: { protectedDacl: true, ownerSid: OWNER, aces: [
        { sid: OWNER, type: 'allow', rights: 'full' },
        { sid: SID_EVERYONE, type: 'allow', rights: 'read' }] },
    })],
    ['acl_not_protected', goodFacts({
      acl: { protectedDacl: false, ownerSid: OWNER, aces: [
        { sid: OWNER, type: 'allow', rights: 'full' }] },
    })],
    ['acl_owner_mismatch', goodFacts({
      acl: { protectedDacl: true, ownerSid: 'S-1-5-21-9', aces: [
        { sid: OWNER, type: 'allow', rights: 'full' }] },
    })],
    ['acl_foreign_grant', goodFacts({
      acl: { protectedDacl: true, ownerSid: OWNER, aces: [
        { sid: OWNER, type: 'allow', rights: 'full' },
        { sid: SID_SYSTEM, type: 'allow', rights: 'full' }] },
    })],
    ['reparse_point', goodFacts({ isReparse: true, reparseTag: 0xa0000003 })],
    ['hardlink_count', goodFacts({ hardLinkCount: 2 })],
    ['alternate_data_stream', goodFacts({ alternateDataStreams: ['hidden'] })],
    ['path_missing', goodFacts({ exists: false, kind: 'missing' })],
  ];
  for (const [code, facts] of cases) {
    const mock = mockNative();
    mock.state.factsByPath.set(SEG, facts);
    const binding = bindingWith(mock);
    assert.throws(() => binding.inspectPath(SEG, 'file'),
      (e) => e.code === code, code);
    // Append must refuse before writing a single byte.
    assert.throws(() => binding.openAppend(SEG), (e) => e.code === code, code);
    assert.equal(mock.state.appended.length, 0, code);
  }
  // ADS in the path name itself is refused before inspection.
  const binding = bindingWith(mockNative());
  assert.throws(() => binding.inspectPath(`${SEG}:hidden`, 'file'),
    (e) => e.code === 'alternate_data_stream');
});

test('mock native: lock contention refuses, release frees (LockFileEx)', () => {
  const mock = mockNative();
  const binding = bindingWith(mock);
  const lockPath = `${DIR}\\writer.lock`;
  const first = binding.acquireSingleWriterLock(lockPath);
  assert.equal(first.mechanism, 'lockfileex');
  assert.throws(() => binding.acquireSingleWriterLock(lockPath),
    (e) => e.code === 'single_writer_lock_held');
  first.release();
  const second = binding.acquireSingleWriterLock(lockPath);
  second.release();
  second.release(); // idempotent
});

test('mock native: append writes then flushes; disk-full holds intent', () => {
  const mock = mockNative();
  const binding = bindingWith(mock);
  const handle = binding.openAppend(SEG);
  handle.appendAndFlush(Buffer.from('frame-1'));
  assert.equal(mock.state.appended.length, 1);
  assert.equal(mock.state.flushed, 1);
  handle.close();

  const full = mockNative();
  const err = new Error('disk full'); err.errno = 112;
  full.state.writeError = err;
  const failing = bindingWith(full).openAppend(SEG);
  assert.throws(() => failing.appendAndFlush(Buffer.from('x')),
    (e) => e.code === 'disk_full');
  const verdict = classifyDurabilityError(err);
  assert.equal(verdict.kind, 'disk_full');
  assert.equal(verdict.keepRecordedIntent, true);
  assert.equal(verdict.mayFreshSubmit, false);
});

test('mock native: anchor publish verifies; unknown outcome is held', () => {
  const mock = mockNative();
  const binding = bindingWith(mock);
  const parentIdentity = binding.inspectPath(ANCHOR_DIR, 'directory').identity;
  const bytes = Buffer.from('{"lastSeq":7}');
  const result = binding.publishAnchor(ANCHOR, bytes, parentIdentity);
  assert.equal(result.state, 'published_verified');
  // File flush + move never claims namespace persistence on Windows.
  assert.equal(result.namespacePersistenceClaimed, false);
  assert.ok(mock.state.files.get(ANCHOR).equals(bytes));

  // Parent identity swapped since open: refuse before touching.
  assert.throws(() => binding.publishAnchor(ANCHOR, bytes, 'id:other'),
    (e) => e.code === 'journal_continuity_anchor_invalid');

  // Error after the move was issued: unknown publication, held.
  const unknown = mockNative();
  unknown.state.moveError = new Error('sharing violation');
  unknown.state.moveError.errno = 32;
  const binding2 = bindingWith(unknown);
  const parent2 = binding2.inspectPath(ANCHOR_DIR, 'directory').identity;
  assert.throws(() => binding2.publishAnchor(ANCHOR, bytes, parent2),
    (e) => e.code === 'unknown_publication_held');

  // Published bytes differ from intended: held, never success.
  const corrupt = mockNative({
    readAnchor: () => Buffer.from('{"lastSeq":999}'),
  });
  const binding3 = bindingWith(corrupt);
  const parent3 = binding3.inspectPath(ANCHOR_DIR, 'directory').identity;
  assert.throws(() => binding3.publishAnchor(ANCHOR, bytes, parent3),
    (e) => e.code === 'unknown_publication_held');
});

test('mock native: provisioning creates protected DACL atomically', () => {
  const mock = mockNative();
  const binding = bindingWith(mock);
  const facts = binding.provisionProtectedPath(DIR, 'directory', policy);
  assert.equal(facts.kind, 'directory');
  assert.equal(mock.state.created.length, 1);
  assert.equal(mock.state.created[0].pol.ownerSid, OWNER);
  // A provisioned path that then fails ACL verification refuses.
  const bad = mockNative();
  bad.native.createProtected = (p, kind) => {
    bad.state.factsByPath.set(p, goodFacts({
      kind, acl: { protectedDacl: false, ownerSid: OWNER, aces: [] },
    }));
  };
  assert.throws(
    () => bindingWith(bad).provisionProtectedPath(DIR, 'directory', policy),
    (e) => e.code === 'acl_not_protected',
  );
});

test('error classification keeps recorded intent, never fresh submit', () => {
  const table = [
    [5, 'access_denied'], [32, 'sharing_violation'], [33, 'lock_held'],
    [39, 'disk_full'], [112, 'disk_full'], [9999, 'io_error'],
    ['ENOSPC', 'disk_full'], ['EACCES', 'access_denied'],
    ['EBUSY', 'sharing_violation'], ['EEXIST', 'lock_held'],
  ];
  for (const [input, kind] of table) {
    const verdict = classifyDurabilityError(input);
    assert.equal(verdict.kind, kind, String(input));
    assert.equal(verdict.keepRecordedIntent, true);
    assert.equal(verdict.mayFreshSubmit, false);
  }
});

test('recovery classification: mismatch held/refused, unknown held', () => {
  const base = {
    journal: 'intact', anchor: 'matches_tail',
    publication: 'verified', serverContinuity: 'registered_match',
  };
  const ok = classifyDurabilityRecovery(base);
  assert.equal(ok.classification, 'durable_recorded');
  assert.equal(ok.mayProceedWithRecordedIntent, true);
  assert.equal(ok.mayFreshSubmit, false);

  for (const anchor of ['ahead', 'divergent', 'missing', 'unreadable']) {
    const verdict = classifyDurabilityRecovery({ ...base, anchor });
    assert.equal(verdict.classification, 'refused_integrity', anchor);
    assert.equal(verdict.mayProceedWithRecordedIntent, false, anchor);
    assert.equal(verdict.mayFreshSubmit, false, anchor);
  }
  const behind = classifyDurabilityRecovery(
    { ...base, anchor: 'behind_prefix' });
  assert.equal(behind.classification, 'recorded_intent_held');

  const unknown = classifyDurabilityRecovery(
    { ...base, publication: 'unknown' });
  assert.equal(unknown.classification, 'unknown_publication_held');
  assert.equal(unknown.mayProceedWithRecordedIntent, false);

  const torn = classifyDurabilityRecovery({ ...base, journal: 'torn_tail' });
  assert.equal(torn.classification, 'recorded_intent_held');

  for (const journal of ['missing', 'corrupt']) {
    assert.equal(
      classifyDurabilityRecovery({ ...base, journal }).classification,
      'refused_integrity', journal);
  }
  assert.equal(
    classifyDurabilityRecovery(
      { ...base, serverContinuity: 'divergent' }).classification,
    'refused_integrity');
  // Absence of records is never classified not_recorded here.
  assert.notEqual(
    classifyDurabilityRecovery({ ...base, journal: 'missing' })
      .classification,
    'not_recorded');
});

test('crash table covers every step and forbids fresh submit', () => {
  const steps = CRASH_RECOVERY_TABLE.map((row) => row.step);
  for (const required of [
    'before_append', 'append_write_partial',
    'append_written_not_flushed', 'append_flushed_anchor_not_published',
    'anchor_tmp_written_not_flushed', 'anchor_tmp_flushed_not_published',
    'anchor_publish_issued_outcome_unknown',
    'anchor_published_not_verified', 'anchor_verified',
    'disk_full_during_append_or_publish',
    'sharing_violation_or_antivirus_lock',
    'acl_reparse_hardlink_ads_detected', 'lock_held_by_other_writer',
    'anchor_ahead_of_journal', 'anchor_divergent_or_wrong_journal',
    'journal_missing_anchor_present', 'anchor_missing_journal_present',
  ]) {
    assert.ok(steps.includes(required), required);
  }
  for (const row of CRASH_RECOVERY_TABLE) {
    assert.ok(row.crashWindow && row.observableOnRestart &&
      row.guaranteeScope && row.nextAction, row.step);
    assert.ok(!/fresh.?submit(?!.*never)/i.test(row.nextAction) ||
      /never/i.test(row.nextAction), row.step);
  }
  const plan = JSON.stringify(WINDOWS_NATIVE_PLAN);
  assert.match(plan, /LockFileEx/);
  assert.match(plan, /FlushFileBuffers/);
  assert.match(plan, /GetFileInformationByHandleEx/);
  assert.ok(FORBIDDEN_DURABILITY_MECHANISMS
    .some((m) => m.includes('REPLACEFILE_WRITE_THROUGH')));
  // The plan's mechanism is the documented MoveFileExW
  // write-through + parent flush; REPLACEFILE_WRITE_THROUGH
  // appears only as the forbidden ReplaceFile flag.
  assert.match(plan, /MOVEFILE_WRITE_THROUGH/);
  assert.ok(FORBIDDEN_DURABILITY_MECHANISMS
    .some((m) => m.includes('without') &&
      m.includes('Gate 3')));
});

test('posix binding: real append/flush/anchor/lock on tmpdir', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durability-'));
  try {
    const binding = new PosixDurabilityBinding();
    const caps = binding.capabilities();
    assert.equal(caps.nativeAvailable, true);
    assert.equal(caps.osReleasedSingleWriterLock, false);
    assert.equal(caps.powerLossDurability, 'posix_fsync_scoped');

    const journalDir = path.join(root, 'journal');
    const anchorDir = path.join(root, 'anchor');
    binding.provisionProtectedPath(journalDir, 'directory', null);
    binding.provisionProtectedPath(anchorDir, 'directory', null);
    assert.equal(fs.statSync(journalDir).mode & 0o777, 0o700);

    const segment = path.join(journalDir, 'journal-000001.seg');
    binding.provisionProtectedPath(segment, 'file', null);
    const handle = binding.openAppend(segment);
    handle.appendAndFlush(Buffer.from('frame-1\n'));
    handle.appendAndFlush(Buffer.from('frame-2\n'));
    handle.close();
    assert.equal(fs.readFileSync(segment, 'utf8'), 'frame-1\nframe-2\n');

    const lockPath = path.join(journalDir, 'writer.lock');
    const lock = binding.acquireSingleWriterLock(lockPath);
    assert.equal(lock.mechanism, 'posix_o_excl');
    assert.throws(() => binding.acquireSingleWriterLock(lockPath),
      (e) => e.code === 'single_writer_lock_held');
    lock.release();
    assert.equal(fs.existsSync(lockPath), false);

    const anchorPath = path.join(anchorDir, 'continuity-anchor.json');
    const parentIdentity = binding.inspectPath(anchorDir, 'directory').identity;
    const result = binding.publishAnchor(
      anchorPath, Buffer.from('{"lastSeq":2}'), parentIdentity);
    assert.equal(result.state, 'published_verified');
    assert.equal(result.namespacePersistenceClaimed, true);
    assert.equal(fs.readFileSync(anchorPath, 'utf8'), '{"lastSeq":2}');
    assert.throws(
      () => binding.publishAnchor(anchorPath, Buffer.from('x'), 'dev:other'),
      (e) => e.code === 'journal_continuity_anchor_invalid');

    // Symlink (reparse analogue) and broad mode refuse.
    const link = path.join(journalDir, 'link.seg');
    fs.symlinkSync(segment, link);
    assert.throws(() => binding.inspectPath(link, 'file'),
      (e) => e.code === 'reparse_point');
    fs.chmodSync(segment, 0o644);
    assert.throws(() => binding.inspectPath(segment, 'file'),
      (e) => e.code === 'mode_too_broad');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// AC-03: the durability seam lives inside Journal.open — lock,
// append+flush and anchor publication go through the resolved
// binding, and an unlinked native binding refuses before any
// filesystem mutation.
const { Journal } = require('../dist/journal');

function journalFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'durability-journal-'));
  fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return {
    root,
    dir: path.join(root, 'journal'),
    continuityAnchorPath: path.join(root, 'journal.anchor.json'),
    registrationId: 'reg-1',
  };
}

test('Journal.open: unlinked Windows binding refuses native_unavailable, untouched', (t) => {
  const fx = journalFixture(t);
  assert.throws(() => Journal.open({
    ...fx,
    provisionNewJournal: true,
    guard: { platform: 'windows', aclPolicy: policy },
    durability: new WindowsDurabilityBinding(null, policy),
  }), (e) => e.code === 'native_unavailable');
  assert.equal(fs.existsSync(fx.dir), false);
  assert.equal(fs.existsSync(fx.continuityAnchorPath), false);
});

test('Journal.open: platform-mismatched binding refuses before mutation', (t) => {
  const fx = journalFixture(t);
  assert.throws(() => Journal.open({
    ...fx,
    provisionNewJournal: true,
    durability: new WindowsDurabilityBinding(null, policy),
  }), (e) => e.code === 'durability_platform_mismatch');
  assert.equal(fs.existsSync(fx.dir), false);
});

test('Journal.open: lock/append/anchor go through the injected binding', (t) => {
  const fx = journalFixture(t);
  const calls = [];
  class SpyBinding extends PosixDurabilityBinding {
    acquireSingleWriterLock(p) {
      calls.push('lock');
      return super.acquireSingleWriterLock(p);
    }
    openAppend(p) {
      calls.push('openAppend');
      const handle = super.openAppend(p);
      return {
        appendAndFlush: (bytes) => {
          calls.push('appendAndFlush');
          handle.appendAndFlush(bytes);
        },
        close: () => handle.close(),
      };
    }
    publishAnchor(p, bytes, identity) {
      calls.push('publishAnchor');
      return super.publishAnchor(p, bytes, identity);
    }
  }
  const journal = Journal.open({
    ...fx, provisionNewJournal: true, durability: new SpyBinding(),
  });
  assert.deepEqual(calls, ['lock', 'openAppend', 'appendAndFlush', 'publishAnchor']);
  assert.equal(journal.durabilityCapabilities().nativeAvailable, true);
  assert.equal(journal.durabilityCapabilities().platform, 'posix');
  // Single writer is the binding lock: a second open refuses.
  assert.throws(() => Journal.open({ ...fx }),
    (e) => e.code === 'single_writer_lock_held');
  journal.close();
  // Reopen through the default binding; genesis + anchor verify.
  const reopened = Journal.open({ ...fx });
  assert.equal(reopened.allRecords.length, 1);
  assert.equal(reopened.allRecords[0].transition, 'journal_initialized');
  reopened.close();
});
