'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- Node built-in test
 * runner against the CommonJS dist build; require() is the correct loader
 * here (this package compiles to CommonJS). */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Journal } = require('../dist/journal');

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kanso-daemon-test-'));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function registration(overrides = {}) {
  return {
    schemaVersion: 1,
    registrationId: 'reg-1',
    registrationGeneration: 3,
    recipientId: 'recipient-a',
    providerKind: 'codex',
    routeKind: 'queue',
    homeRef: 'codex-home-a',
    homeIdentityLocal: 'vol1:file42',
    accountHomeIdentity: 'acct-home-a',
    providerThreadRef: 'thread-a',
    workspaceRef: 'side-project',
    providerVersionPin: 'codex-1.2.3+sha256:abc',
    poolLeaseRequirement: {
      mode: 'check', leaseScope: 'inject_only', ownership: 'external_owned',
    },
    enabled: true,
    ...overrides,
  };
}

function binding(overrides = {}) {
  return {
    recipientId: 'recipient-a',
    messageId: 'msg-1',
    deliveryId: 'del-1',
    attemptId: 'att-1',
    attemptNo: 1,
    nodeId: 'node-1',
    registrationId: 'reg-1',
    registrationGeneration: 3,
    sessionGeneration: 7,
    routeEpoch: 2,
    claimLeaseId: 'claim-1',
    providerThreadRef: 'thread-a',
    homeIdentityLocal: 'vol1:file42',
    accountHomeIdentity: 'acct-home-a',
    routeKind: 'queue',
    commandId: 'cmd-1',
    payloadDigest: 'sha256:deadbeef',
    capabilityVersion: 1,
    ...overrides,
  };
}

/** Continuity anchor sits beside, never inside, the journal directory. */
function anchorPathFor(dir) {
  return path.join(path.dirname(dir), `${path.basename(dir)}.anchor.json`);
}

function journalOptions(dir, extra = {}) {
  return {
    dir,
    registrationId: 'reg-1',
    continuityAnchorPath: anchorPathFor(dir),
    ...extra,
  };
}

/** Explicit provisioning: the only way a journal+anchor pair is created. */
function provisionJournal(dir, extra = {}) {
  return Journal.open(journalOptions(dir, { provisionNewJournal: true, ...extra }));
}

/** Normal open: never creates; missing journal/anchor fails closed. */
function reopenJournal(dir, extra = {}) {
  return Journal.open(journalOptions(dir, extra));
}

/** C2 Pool ok echoing the exact request binding + expected lease. */
function poolOk(req, overrides = {}) {
  return {
    kind: 'ok',
    registrationId: req.registrationId,
    registrationGeneration: req.registrationGeneration,
    sessionGeneration: req.sessionGeneration,
    recipientId: req.recipientId,
    homeRef: req.homeRef,
    ownership: req.expectedOwnership,
    leaseScope: req.expectedLeaseScope,
    poolLeaseRef: 'pool-lease-1',
    fencingEpoch: 11,
    expiresAtMs: Date.now() + 60_000,
    ...overrides,
  };
}

function permissionOk(overrides = {}) {
  return {
    allowed: true,
    checkedAtMs: Date.now(),
    validUntilMs: Date.now() + 60_000,
    denialCode: null,
    ...overrides,
  };
}

/** Granted admission retaining the exact server binding from the request. */
function admissionGranted(req, grantOverrides = {}, permissionOverrides = {}) {
  return {
    kind: 'granted',
    grant: {
      admissionId: 'adm-1',
      admittedAtMs: Date.now(),
      idempotentReplay: false,
      binding: { ...req.binding },
      injectPermission: permissionOk(permissionOverrides),
      ...grantOverrides,
    },
  };
}

/** Fresh all-ok local preflight echoing the exact local binding. */
function preflightOk(req, overrides = {}) {
  const b = req.binding;
  return {
    registrationId: b.registrationId,
    registrationGeneration: b.registrationGeneration,
    sessionGeneration: b.sessionGeneration,
    providerThreadRef: b.providerThreadRef,
    homeIdentityLocal: b.homeIdentityLocal,
    modelOk: true,
    policyOk: true,
    processOk: true,
    threadOk: true,
    idle: true,
    integrityOk: true,
    observedAtMs: Date.now(),
    ...overrides,
  };
}

module.exports = {
  tmpDir, registration, binding, poolOk, permissionOk, admissionGranted,
  preflightOk, anchorPathFor, journalOptions, provisionJournal, reopenJournal,
};
