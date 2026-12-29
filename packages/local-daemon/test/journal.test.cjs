'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Journal } = require('../dist/journal');
const {
  tmpDir, binding, anchorPathFor, journalOptions, provisionJournal,
  reopenJournal,
} = require('./helpers.cjs');

function transitions(journal) {
  return journal.allRecords.map((r) => r.transition);
}

test('provisioning creates genesis + anchor; reopen preserves chain', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  assert.deepEqual(transitions(journal), ['journal_initialized']);
  assert.equal(journal.allRecords[0].detail.journalId, journal.journalId);
  assert.equal(journal.continuityAnchor.journalId, journal.journalId);
  assert.equal(journal.continuityAnchor.lastSeq, 1);
  assert.ok(fs.existsSync(anchorPathFor(dir)), 'anchor outside journal dir');
  journal.append('intent_prepared', binding(), 'cmd-1');
  journal.append('admission_granted', binding(), 'cmd-1');
  journal.append('inject_started', binding(), 'cmd-1');
  assert.equal(journal.lastSeq, 4);
  assert.equal(journal.continuityAnchor.lastSeq, 4);
  assert.equal(journal.continuityAnchor.lastHash, journal.lastHash);
  journal.close();

  const reopened = reopenJournal(dir);
  assert.equal(reopened.allRecords.length, 4);
  assert.equal(reopened.recovery.tornTailBytes, 0);
  assert.equal(reopened.journalId, journal.journalId);
  assert.equal(reopened.allRecords[3].transition, 'inject_started');
  assert.equal(reopened.allRecords[2].prevHash, reopened.allRecords[1].hash);
  reopened.close();
});

test('normal open never creates a journal or anchor', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  assert.throws(() => reopenJournal(dir), (e) => e.code === 'journal_missing');
  assert.equal(fs.existsSync(dir), false, 'open must not create the directory');
  assert.equal(fs.existsSync(anchorPathFor(dir)), false);
});

test('anchor inside the journal directory is rejected', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  assert.throws(
    () => Journal.open({
      dir, registrationId: 'reg-1',
      continuityAnchorPath: path.join(dir, 'anchor.json'),
      provisionNewJournal: true,
    }),
    (e) => e.code === 'journal_anchor_inside_journal',
  );
  assert.equal(fs.existsSync(dir), false);
});

test('J2: deleting the whole journal fails closed, never fresh-empty', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  journal.append('intent_prepared', binding(), 'cmd-1');
  journal.close();
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(fs.existsSync(anchorPathFor(dir)), 'anchor survives journal loss');
  assert.throws(() => reopenJournal(dir), (e) => e.code === 'journal_missing');
  // Even explicit provisioning must not recreate over a surviving anchor.
  assert.throws(
    () => provisionJournal(dir), (e) => e.code === 'journal_missing',
  );
  assert.equal(fs.existsSync(dir), false, 'no fresh journal was created');
});

test('J2: missing anchor fails closed; journal is not adopted', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  journal.append('intent_prepared', binding(), 'cmd-1');
  journal.close();
  fs.unlinkSync(anchorPathFor(dir));
  assert.throws(
    () => reopenJournal(dir),
    (e) => e.code === 'journal_continuity_anchor_missing',
  );
  assert.throws(
    () => provisionJournal(dir),
    (e) => e.code === 'journal_continuity_anchor_missing',
  );
});

test('J2: empty, deleted or truncated segment fails closed', (t) => {
  const base = tmpDir(t);

  const emptied = path.join(base, 'emptied');
  let journal = provisionJournal(emptied);
  journal.append('intent_prepared', binding(), 'cmd-1');
  journal.close();
  fs.writeFileSync(path.join(emptied, 'journal-000001.seg'), '');
  assert.throws(() => reopenJournal(emptied), (e) => e.code === 'journal_empty');

  const deleted = path.join(base, 'deleted');
  journal = provisionJournal(deleted);
  journal.append('intent_prepared', binding(), 'cmd-1');
  journal.close();
  fs.unlinkSync(path.join(deleted, 'journal-000001.seg'));
  assert.throws(() => reopenJournal(deleted), (e) => e.code === 'journal_missing');

  const truncated = path.join(base, 'truncated');
  journal = provisionJournal(truncated);
  journal.append('intent_prepared', binding(), 'cmd-1');
  journal.append('admission_granted', binding(), 'cmd-1');
  journal.close();
  const segment = path.join(truncated, 'journal-000001.seg');
  const buf = fs.readFileSync(segment);
  const firstFrame = 8 + buf.readUInt32LE(4) + 32; // genesis frame only
  fs.truncateSync(segment, firstFrame);
  assert.throws(
    () => reopenJournal(truncated),
    (e) => e.code === 'journal_continuity_failed',
    'anchor ahead of truncated journal must fail',
  );
});

test('J2: replaced journal directory fails anchor identity check', (t) => {
  const base = tmpDir(t);
  const dir = path.join(base, 'reg');
  const original = provisionJournal(dir);
  original.append('intent_prepared', binding(), 'cmd-1');
  original.close();

  // A different, internally-valid journal for the same registration.
  const other = path.join(base, 'other');
  const replacement = provisionJournal(other);
  replacement.append('intent_prepared', binding(), 'cmd-1');
  replacement.close();
  assert.notEqual(replacement.journalId, original.journalId);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(other, dir);
  assert.throws(
    () => reopenJournal(dir),
    (e) => e.code === 'journal_continuity_failed',
  );
});

test('J2: corrupt anchor fails closed', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  journal.close();
  fs.writeFileSync(anchorPathFor(dir), '{"v":1,"journalId":"forged"}');
  assert.throws(
    () => reopenJournal(dir),
    (e) => e.code === 'journal_continuity_anchor_invalid',
  );
});

test('anchor behind journal tail is the crash window and catches up', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  const anchorAfterGenesis = fs.readFileSync(anchorPathFor(dir), 'utf8');
  journal.append('intent_prepared', binding(), 'cmd-1');
  const tailSeq = journal.lastSeq;
  journal.close();
  // Simulate crash after segment fsync, before anchor rewrite landed.
  fs.writeFileSync(anchorPathFor(dir), anchorAfterGenesis);
  const reopened = reopenJournal(dir);
  assert.equal(reopened.lastSeq, tailSeq);
  assert.equal(reopened.continuityAnchor.lastSeq, tailSeq);
  reopened.close();
});

test('provisioning into a pre-created empty directory works', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  fs.mkdirSync(dir, { mode: 0o700 });
  const journal = provisionJournal(dir);
  assert.deepEqual(transitions(journal), ['journal_initialized']);
  journal.close();
  // Provisioning again over the valid pair is idempotent, not a reset.
  const again = provisionJournal(dir);
  assert.equal(again.journalId, journal.journalId);
  again.close();
});

test('second writer is refused while the first holds the lock', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  assert.throws(
    () => reopenJournal(dir), (e) => e.code === 'single_writer_lock_held',
  );
  journal.close();
  const again = reopenJournal(dir);
  again.close();
});

test('torn tail seals segment, records recovery_hold, reopens cleanly', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  journal.append('intent_prepared', binding(), 'cmd-1');
  journal.append('admission_granted', binding(), 'cmd-1');
  journal.simulateCrashForTest();
  const segment = path.join(dir, 'journal-000001.seg');
  const before = fs.readFileSync(segment);
  fs.appendFileSync(segment, before.subarray(0, 17)); // partial next frame

  const recovered = reopenJournal(dir);
  assert.ok(recovered.recovery.tornTailBytes > 0);
  assert.equal(recovered.recovery.sealedSegment, 'journal-000001.seg');
  assert.deepEqual(transitions(recovered), [
    'journal_initialized', 'intent_prepared', 'admission_granted',
    'recovery_hold',
  ]);
  assert.equal(fs.readFileSync(segment).length, before.length + 17);
  assert.ok(fs.existsSync(path.join(dir, 'journal-000002.seg')));
  recovered.close();

  // Sealed torn segment + recovery_hold segment must reopen, not fail.
  const again = reopenJournal(dir);
  assert.equal(again.recovery.tornTailBytes, 0);
  assert.deepEqual(transitions(again), transitions(recovered));
  again.close();
});

test('bit flip in a middle record fails closed as integrity failure', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  journal.append('intent_prepared', binding(), 'cmd-1');
  journal.append('admission_granted', binding(), 'cmd-1');
  journal.simulateCrashForTest();
  const segment = path.join(dir, 'journal-000001.seg');
  const buf = fs.readFileSync(segment);
  buf[40] ^= 0xff; // inside the genesis record payload
  fs.writeFileSync(segment, buf);
  assert.throws(
    () => reopenJournal(dir), (e) => e.code === 'journal_integrity_failed',
  );
});

test('segment sequence gap fails closed', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  journal.close();
  fs.writeFileSync(path.join(dir, 'journal-000003.seg'), '', { mode: 0o600 });
  assert.throws(
    () => reopenJournal(dir), (e) => e.code === 'journal_integrity_failed',
  );
});

test('journal of another registration is refused', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  journal.append('intent_prepared', binding(), 'cmd-1');
  journal.close();
  assert.throws(
    () => Journal.open(journalOptions(dir, { registrationId: 'reg-other' })),
    (e) => e.code === 'journal_continuity_failed',
  );
});

test('symlinked journal directory fails closed', (t) => {
  const base = tmpDir(t);
  const real = path.join(base, 'real');
  fs.mkdirSync(real, { mode: 0o700 });
  const link = path.join(base, 'link');
  fs.symlinkSync(real, link);
  assert.throws(() => provisionJournal(link), (e) => e.code === 'reparse_point');
});

test('group/world-readable journal directory fails closed', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  fs.mkdirSync(dir, { mode: 0o755 });
  fs.chmodSync(dir, 0o755);
  assert.throws(() => provisionJournal(dir), (e) => e.code === 'mode_too_broad');
});

test('snapshot matches journal tail and detects divergence', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir);
  journal.append('intent_prepared', binding(), 'cmd-1');
  journal.writeSnapshot();
  assert.equal(journal.snapshotMatchesJournal(), true);
  journal.append('admission_granted', binding(), 'cmd-1');
  assert.equal(journal.snapshotMatchesJournal(), false);
  journal.close();
});

test('capacity cap refuses new intents but not settlement records', (t) => {
  const dir = path.join(tmpDir(t), 'reg');
  const journal = provisionJournal(dir, { maxUnsettled: 1 });
  journal.append('intent_prepared', binding(), 'cmd-1');
  assert.throws(
    () => journal.append('intent_prepared', binding({ commandId: 'cmd-2' }), 'cmd-2'),
    (e) => e.code === 'journal_capacity',
  );
  journal.append('settled', binding(), 'cmd-1', { disposition: 'aborted' });
  journal.append('intent_prepared', binding({ commandId: 'cmd-2' }), 'cmd-2');
  journal.close();
});
