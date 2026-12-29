// L3 composed rehearsal harness (fault matrix §2, ADR-0039).
// Test-only composition of the three reviewed slices: journal
// sidecar (packages/local-daemon dist, CommonJS) + Codex B wrapper
// over MockCodexSeam + FakeS1/FakePool implementing the journal
// ports with S1-shaped state behind the adapters in adapters.mjs.
// No PostgreSQL, no Windows, no native Codex, no production import.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { CodexBWrapper } from "../../src/codex-b/wrapper.mjs";
import { MockCodexSeam } from "../../src/codex-b/mock-seam.mjs";
import {
  JournalPermitAuthority,
  WrapperSubmitRoute,
  mapAdmissionRequestToS1,
  mapDispositionToEvidence,
  mapS1GrantToJournalGrant,
  attemptDigestBindingFor,
  evidencePayloadHashFor,
  mapS1Permission,
  serverDeliveryBindingDigestFor,
  wrapperRegistrationFor,
} from "./adapters.mjs";

const require = createRequire(import.meta.url);
const dist = (name) =>
  require(`../../../../packages/local-daemon/dist/${name}.js`);
export const { Journal } = dist("journal");
export const { Sidecar } = dist("sidecar");
export const { parseRegistration } = dist("registration");
export const { classifyRecovery, deriveAttempts } = dist("attempt-machine");
export const { grantIntakeRejectionReason, evaluateInjectPermission } =
  dist("admission");

export const T0 = Date.parse("2026-12-29T00:00:00.000Z");
export const PAYLOAD = "rehearsal payload";
export const CONTENT_CIPHERTEXT = Buffer.from("ciphertext-fixture-v1");
export const IDS = Object.freeze({
  registrationId: "22222222-2222-4222-8222-222222222222",
  claimLeaseId: "33333333-3333-4333-8333-333333333333",
  commandId: "11111111-1111-4111-8111-111111111111",
  commandId2: "11111111-1111-4111-8111-111111111112",
  recipientId: "44444444-4444-4444-8444-444444444444",
  messageId: "55555555-5555-4555-8555-555555555555",
  deliveryId: "66666666-6666-4666-8666-666666666666",
  attemptId: "77777777-7777-4777-8777-777777777777",
  nodeId: "88888888-8888-4888-8888-888888888888",
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Local wrapper config the journal registration does not carry yet. */
export const LOCAL_CONFIG = Object.freeze({
  homeBareName: ".codex-2",
  homeRealPath: "/local/homes/.codex-2",
  workspaceCwd: "/local/workspace/project",
  model: "model-a",
  allowedModels: ["model-a"],
  policy: {
    sandbox: "readOnly",
    approval: "on-request",
    networkAccess: false,
    mcpServers: [],
    hookTrust: "trusted",
  },
});

export function rehearsalRegistration(overrides = {}) {
  return {
    schemaVersion: 1,
    registrationId: IDS.registrationId,
    registrationGeneration: 3,
    recipientId: IDS.recipientId,
    providerKind: "codex",
    routeKind: "queue",
    homeRef: "codex-home-a",
    homeIdentityLocal: "vol1:file42",
    accountHomeIdentity: "acct-home-a",
    providerThreadRef: "thread-1",
    workspaceRef: "side-project",
    providerVersionPin: "codex-1.2.3+sha256:abc",
    poolLeaseRequirement: {
      mode: "check", leaseScope: "inject_only", ownership: "external_owned",
    },
    enabled: true,
    ...overrides,
  };
}

export function rehearsalBinding(overrides = {}) {
  const binding = {
    recipientId: IDS.recipientId,
    messageId: IDS.messageId,
    deliveryId: IDS.deliveryId,
    attemptId: IDS.attemptId,
    attemptNo: 1,
    nodeId: IDS.nodeId,
    registrationId: IDS.registrationId,
    registrationGeneration: 3,
    sessionGeneration: 7,
    routeEpoch: 2,
    claimLeaseId: IDS.claimLeaseId,
    providerThreadRef: "thread-1",
    homeIdentityLocal: "vol1:file42",
    accountHomeIdentity: "acct-home-a",
    routeKind: "queue",
    commandId: IDS.commandId,
    capabilityVersion: 1,
    ...overrides,
  };
  // Journal payloadDigest is S1 server delivery-binding digest
  // (sha256:-prefixed representation), never plaintext content hash.
  binding.payloadDigest ??= `sha256:${serverDeliveryBindingDigestFor({
    messageId: binding.messageId,
    deliveryId: binding.deliveryId,
    attemptId: binding.attemptId,
    recipientId: binding.recipientId,
    contentCiphertext: CONTENT_CIPHERTEXT,
  })}`;
  return binding;
}

export class FakeClock {
  constructor(startMs = T0) {
    this.t = startMs;
  }
  now = () => this.t;
  advance(ms) {
    this.t += ms;
    return this.t;
  }
  iso() {
    return new Date(this.t).toISOString();
  }
  isoAt(ms) {
    return new Date(ms).toISOString();
  }
}

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** FakePool: PoolLeaseChecker port, scriptable per purpose. */
export class FakePool {
  constructor(clock) {
    this.clock = clock;
    this.calls = [];
    this.lease = {
      poolLeaseRef: "pool-lease-1",
      fencingEpoch: 11,
      expiresAtMs: clock.now() + 60_000,
    };
    this.script = {};
  }
  ok(req, overrides = {}) {
    return {
      kind: "ok",
      registrationId: req.registrationId,
      registrationGeneration: req.registrationGeneration,
      sessionGeneration: req.sessionGeneration,
      recipientId: req.recipientId,
      homeRef: req.homeRef,
      ownership: req.expectedOwnership,
      leaseScope: req.expectedLeaseScope,
      ...this.lease,
      ...overrides,
    };
  }
  async check(req) {
    this.calls.push(req);
    const scripted = this.script[req.purpose];
    if (scripted) return scripted(req, this);
    return this.ok(req);
  }
}

/**
 * FakeS1: AdmissionClient + CanonicalConfirmer ports with S1-shaped
 * state. Grants/evidence are stored in S1 shape and cross the
 * adapters on every call, so shape mismatches surface here exactly
 * as they would against the real service (minus PostgreSQL CAS).
 */
export class FakeS1 {
  constructor({ clock, registration, canonicalStorePath = null }) {
    this.clock = clock;
    this.registration = registration;
    this.grants = new Map();
    this.grantCount = 0;
    this.admissionRequests = [];
    this.flatRequests = [];
    this.recheckCalls = [];
    this.canonicalCalls = [];
    this.evidenceById = new Map();
    this.holds = [];
    this.conflicts = [];
    this.provenance = null;
    this.providerSessionRef = "provider-session-1";
    // Live permission state; flip mid-await to script invalidation.
    this.permission = { allowed: true, denialCode: null, validForMs: 60_000 };
    this.admissionScript = null;
    this.recheckScript = null;
    this.confirmScript = [];
    this.grantMutator = null;
    this.canonicalStorePath = canonicalStorePath;
    this.canonicalPayloads = new Map();
    if (canonicalStorePath && fs.existsSync(canonicalStorePath)) {
      const stored = JSON.parse(fs.readFileSync(canonicalStorePath, "utf8"));
      for (const [id, record] of Object.entries(stored)) {
        this.canonicalPayloads.set(id, record);
      }
    }
  }
  #retainCanonicalPayload(evidence) {
    const record = { evidence, hash: evidencePayloadHashFor(evidence) };
    if (this.canonicalStorePath) {
      // I-03-R1: publish into the in-memory map only AFTER the
      // complete durable write (tmp write + fsync + rename +
      // directory fsync) succeeds. A cache hit must be proof of
      // durability; a failed retain leaves no entry, so a later
      // confirm retries persistence before any server confirmation
      // instead of skipping it and losing the replay payload.
      const next = new Map(this.canonicalPayloads);
      next.set(evidence.evidenceId, record);
      const tmp = `${this.canonicalStorePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(next)));
      const fd = fs.openSync(tmp, "r");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, this.canonicalStorePath);
      const dirFd = fs.openSync(path.dirname(this.canonicalStorePath), "r");
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    }
    this.canonicalPayloads.set(evidence.evidenceId, record);
    return record;
  }

  permissionS1() {
    const p = this.permission;
    return {
      allowed: p.allowed,
      checkedAt: this.clock.iso(),
      validUntil: p.allowed
        ? this.clock.isoAt(p.validUntilMs ?? this.clock.now() + p.validForMs)
        : null,
      denialCode: p.allowed ? null : p.denialCode,
    };
  }

  setPermission(permission) {
    this.permission = { validForMs: 60_000, denialCode: null, ...permission };
  }

  #s1Grant(projection, record, idempotentReplay) {
    return {
      admissionId: record.admissionId,
      evidenceState: "admitted",
      admittedAt: this.clock.iso(),
      binding: {
        recipientAgentId: projection.recipientId,
        deliveryId: projection.deliveryId,
        attemptId: projection.attemptId,
        attemptNo: projection.attemptNo,
        nodeId: projection.nodeId,
        registrationId: projection.registrationId,
        sessionGeneration: projection.sessionGeneration,
        routeEpoch: projection.routeEpoch,
        leaseId: projection.claimLeaseId,
        commandId: projection.commandId,
        payloadDigest: record.serverDeliveryBindingDigest,
        capabilityVersion: projection.capabilityVersion,
      },
      idempotentReplay,
      injectPermission: this.permissionS1(),
    };
  }

  async requestAdmission(request) {
    this.admissionRequests.push(request);
    const mapped = mapAdmissionRequestToS1(request);
    this.flatRequests.push(mapped);
    const flat = mapped.flat;
    if (!UUID.test(flat.commandId) || !UUID.test(flat.registrationId) ||
        !UUID.test(flat.leaseId) || !/^[0-9a-f]{64}$/.test(flat.payloadDigest)) {
      return { kind: "unknown", reasonCode: "admission_request_invalid" };
    }
    if (this.admissionScript) return this.admissionScript(request, this);
    const projection = request.binding;
    let record = this.grants.get(projection.commandId);
    const replay = record !== undefined;
    if (!record) {
      this.grantCount += 1;
      record = {
        admissionId: `adm-${this.grantCount}`,
        serverDeliveryBindingDigest: serverDeliveryBindingDigestFor({
          messageId: projection.messageId,
          deliveryId: projection.deliveryId,
          attemptId: projection.attemptId,
          recipientId: projection.recipientId,
          contentCiphertext: CONTENT_CIPHERTEXT,
        }),
      };
      this.grants.set(projection.commandId, record);
    }
    const s1Grant = this.#s1Grant(projection, record, replay);
    if (this.grantMutator) this.grantMutator(s1Grant);
    const result = mapS1GrantToJournalGrant(s1Grant, {
      binding: projection,
      registration: this.registration,
    });
    if (!result.ok) return { kind: "unknown", reasonCode: result.reasonCode };
    this.provenance = result.provenance;
    return { kind: "granted", grant: result.grant };
  }

  /** Lookup semantics: current permission, never a new grant. */
  async recheckInjectPermission(request) {
    this.recheckCalls.push(request);
    if (this.recheckScript) return this.recheckScript(request, this);
    const mapped = mapS1Permission(this.permissionS1());
    if (!mapped.ok) throw new Error("fake permission malformed");
    return mapped.permission;
  }

  async confirm(request) {
    this.canonicalCalls.push(request);
    const evidenceId = request.evidenceId ?? `ev:${request.binding.commandId}`;
    const retained = this.canonicalPayloads.get(evidenceId);
    const mapped = mapDispositionToEvidence(request, {
      providerSessionRef: this.providerSessionRef,
      observedAtIso: retained?.evidence.observedAt ?? this.clock.iso(),
    });
    if (!mapped.ok) {
      this.holds.push({ request, reasonCode: mapped.reasonCode });
      return "unknown";
    }
    const evidence = retained?.evidence ?? mapped.evidence;
    const hash = evidencePayloadHashFor(mapped.evidence);
    if (retained && retained.hash !== hash) {
      this.conflicts.push({ existing: retained.evidence, candidate: mapped.evidence });
      return "unknown";
    }
    if (!retained) this.#retainCanonicalPayload(evidence);
    const existing = this.evidenceById.get(evidence.evidenceId);
    if (existing && existing.hash !== hash) {
      this.conflicts.push({ existing: existing.evidence, candidate: evidence });
      return "unknown";
    }
    if (!existing) this.evidenceById.set(evidence.evidenceId, { evidence, hash });
    const verdict = this.confirmScript.shift() ?? "canonical";
    if (verdict === "throw") throw new Error("canonical response lost");
    return verdict;
  }
}

function preflightOk(req, clock) {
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
    observedAtMs: clock.now(),
  };
}

/**
 * Compose one rehearsal lane. Returns every fake + counter the fault
 * matrix §2.6 requires. `run()` is the caller: it ACKs (spy) only
 * after a settled result with the settled record durable.
 */
export function setupRehearsal(t, options = {}) {
  const clock = new FakeClock();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanso-rehearsal-"));
  fs.chmodSync(root, 0o700);
  const journalDir = path.join(root, "journal");
  const anchorPath = path.join(root, "journal.anchor.json");
  const journalOptions = {
    dir: journalDir,
    registrationId: IDS.registrationId,
    continuityAnchorPath: anchorPath,
  };
  const journal = Journal.open({
    ...journalOptions, provisionNewJournal: true,
  });
  t.after(() => {
    try { journal.close(); } catch { /* already closed */ }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const registration = parseRegistration(rehearsalRegistration());
  const pool = new FakePool(clock);
  const canonicalStorePath = path.join(root, "canonical-evidence.json");
  const s1 = new FakeS1({ clock, registration, canonicalStorePath });
  const wrapperTemplate = wrapperRegistrationFor({
    registration, poolLease: pool.lease, localConfig: LOCAL_CONFIG,
  });
  const seam = new MockCodexSeam({
    registration: wrapperTemplate,
    snapshot: {
      threadId: registration.providerThreadRef,
      homeIdentity: registration.homeIdentityLocal,
    },
    ...(options.seam ?? {}),
  });
  const authority = new JournalPermitAuthority({ now: clock.now });
  const wrapper = new CodexBWrapper({ seam, authority, now: clock.now });
  const route = new WrapperSubmitRoute({
    wrapper,
    authority,
    journal,
    registration,
    payloadFor: () => options.payload ?? PAYLOAD,
    poolLeaseFor: () => pool.lease,
    localConfig: LOCAL_CONFIG,
    digestBindingFor: attemptDigestBindingFor,
    finalPermissionFor: async (binding, permit) => {
      const projection = {
        recipientId: binding.recipientId, messageId: binding.messageId,
        deliveryId: binding.deliveryId, attemptId: binding.attemptId,
        attemptNo: binding.attemptNo, nodeId: binding.nodeId,
        registrationId: binding.registrationId,
        registrationGeneration: binding.registrationGeneration,
        sessionGeneration: binding.sessionGeneration,
        routeEpoch: binding.routeEpoch, claimLeaseId: binding.claimLeaseId,
        commandId: binding.commandId, payloadDigest: binding.payloadDigest,
        capabilityVersion: binding.capabilityVersion,
        accountHomeIdentity: binding.accountHomeIdentity,
      };
      const permission = await s1.recheckInjectPermission({
        binding: projection,
        admissionId: permit.facts.admissionId,
        journalAnchor: journal.continuityAnchor,
      });
      // I-01-R1: this fresh response is the final authorization
      // boundary, so it gets the same strict shape/contradiction
      // validation as the journal gate (shared evaluateInjectPermission:
      // literal boolean, well-formed timing, allowed/denial/deadline
      // consistency). Malformed/contradictory => unknown, 0 send.
      // minValidityMs=1 keeps now >= validUntilMs expired (I-01).
      const verdict = evaluateInjectPermission(permission, clock.now(), 1);
      if (!verdict.ok) return { ok: false, code: verdict.reasonCode };
      return { ok: true, validUntilMs: verdict.validUntilMs };
    },
  });
  const preflight = {
    calls: [],
    script: null,
    async check(req) {
      this.calls.push(req);
      if (this.script) return this.script(req);
      return preflightOk(req, clock);
    },
  };
  const sidecar = new Sidecar({
    registration,
    journal,
    pool,
    admission: options.admission ?? s1,
    preflight,
    route,
    canonical: s1,
    nowMs: clock.now,
    ...(options.sidecar ?? {}),
  });
  const ackSpy = { count: 0 };
  const ctx = {
    clock, root, journalDir, anchorPath, journalOptions, journal, canonicalStorePath,
    registration, pool, s1, seam, authority, wrapper, route,
    preflight, sidecar, ackSpy,
    binding: rehearsalBinding(),
    sendCount: () =>
      seam.calls.filter((call) => call.name === "sendIfLoaded").length,
    transitions: () => journal.allRecords.map((record) => record.transition),
    async run(binding = ctx.binding) {
      const result = await sidecar.runAttempt(binding);
      if (result.status === "settled" && result.disposition === "delivered") {
        const last = journal.allRecords[journal.allRecords.length - 1];
        if (last.transition !== "settled") {
          throw new Error("settled result without durable settled record");
        }
        ackSpy.count += 1;
      }
      return result;
    },
  };
  return ctx;
}

/** Bounded wait for an async injection point; no real sleeps. */
export async function until(predicate, label = "condition") {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`until timed out: ${label}`);
}
