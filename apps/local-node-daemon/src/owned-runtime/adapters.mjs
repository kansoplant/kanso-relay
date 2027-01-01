// Real owned-runtime adapters over existing server machinery
// (PR #133 finding 1): bounded-grant registrar against the
// Relay registration API (ADR-0048 launchId idempotency), Pool
// lease client for the supervisor's acquire/activate/renew/
// quiesce/release
// contract, lifecycle metadata journal (distinct from the
// registration-bound delivery journal), and the authenticated
// human-decision surface over the approval broker. Every
// default fails closed: no grant, no Pool endpoint/credential
// or no authenticated human means refusal, never a substitute.
import fs from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { resolveCredentialRef } from "../launcher/credential-ref.mjs";
import { HelperNativeTransport }
  from "../codex-seam/helper-transport.mjs";

const require = createRequire(import.meta.url);
const requireJournal = () => require(
  "../../../../packages/local-daemon/dist/journal.js");

function fail(code) { const e = new Error(code); e.code = code; throw e; }
const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;

async function httpJson(fetchImpl, url, {
  method = "POST", token, body, timeoutMs = 15000,
}) {
  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    fail("owned_adapter_unavailable");
  }
  let data = null;
  try { data = await res.json(); } catch { /* handled below */ }
  if (!res.ok || !isPlain(data)) {
    const code = data?.error?.details?.code ?? data?.error?.code;
    fail(typeof code === "string" && /^[a-z][a-z0-9_]*$/.test(code)
      ? code : "owned_adapter_rejected");
  }
  return data;
}

/**
 * Registrar for RuntimeSupervisor: one bounded admin grant,
 * resolved at call time from its reference, checked against
 * its expiry before the POST, revoked in `finally` when a
 * revoke port is supplied, never cached between launches.
 * The POST carries the daemon launchId, so a lost response
 * replays to the original receipt server-side (ADR-0048);
 * the receipt must echo this launch and be active.
 */
export function createBoundedGrantRegistrar({
  cfg, fetchImpl = fetch, env = process.env,
  now = () => Date.now(), revokeGrant = null,
  resolveCredential = null,
}) {
  const owned = cfg.ownedRuntime;
  return async function registrar({
    launchId, threadId, providerThreadRefHash, requested,
  }) {
    const grant = owned.registrationGrant;
    if (!grant) fail("registration_grant_unavailable");
    if (now() >= grant.expiresAtMs) fail("registration_grant_expired");
    const resolve = resolveCredential ??
      ((ref) => resolveCredentialRef(ref, { env }));
    let token;
    try { token = resolve(grant.credentialRef); }
    catch { fail("registration_grant_unavailable"); }
    if (!isNonEmptyString(token)) fail("registration_grant_unavailable");
    try {
      const receipt = await httpJson(
        fetchImpl, `${cfg.baseUrl}/delivery-registrations`, {
          token,
          timeoutMs: cfg.timeoutMs,
          body: {
            nodeId: owned.nodeId,
            recipientAgentId: cfg.recipientAgentId,
            providerKind: "codex",
            // providerSessionRef is the provider-confirmed
            // thread reference (plan §3); the raw thread id is
            // the providerThreadRef the server hashes.
            providerSessionRef: threadId,
            providerThreadRef: threadId,
            accountHomeIdentity: owned.accountHomeIdentity,
            launchId,
          },
        });
      if (receipt.launchId !== launchId ||
          receipt.status !== "active" ||
          !isNonEmptyString(receipt.registrationId) ||
          !Number.isInteger(receipt.sessionGeneration) ||
          !Number.isInteger(receipt.registrationGeneration) ||
          (receipt.providerThreadRefHash != null &&
            providerThreadRefHash != null &&
            receipt.providerThreadRefHash !== providerThreadRefHash) ||
          requested?.agentId !== cfg.recipientAgentId) {
        fail("registration_receipt_mismatch");
      }
      return receipt;
    } finally {
      token = null;
      if (revokeGrant) {
        try { await revokeGrant(grant.grantId); }
        catch { /* server TTL remains the backstop */ }
      }
    }
  };
}

/**
 * Pool lease client for LeaseOwnership (acquire/renew/release
 * with exact lease/epoch/token binding). The Pool service owns
 * eligibility; this client only presents the configured
 * credential reference and validates nothing into existence —
 * LeaseOwnership validates every grant. No endpoint or
 * credential configured: every call refuses pool_unavailable.
 */
export function createPoolLeaseClient({
  cfg, fetchImpl = fetch, env = process.env, resolveCredential = null,
}) {
  const pool = cfg.ownedRuntime.pool;
  const call = async (action, body) => {
    if (!pool) fail("pool_unavailable");
    const resolve = resolveCredential ??
      ((ref) => resolveCredentialRef(ref, { env }));
    let token;
    try { token = resolve(pool.credentialRef); }
    catch { fail("pool_unavailable"); }
    if (!isNonEmptyString(token)) fail("pool_unavailable");
    try {
      return await httpJson(fetchImpl, `${pool.endpoint}/pool/lease/${action}`, {
        token, body, timeoutMs: pool.timeoutMs,
      });
    } finally { token = null; }
  };
  // Forward the exact binding LeaseOwnership gives us; the
  // Pool response must echo it (lease contract, incl.
  // activate/quiesce).
  return Object.freeze({
    acquire: (args) => call("acquire", args ?? {}),
    activate: (args) => call("activate", args ?? {}),
    renew: (args) => call("renew", args ?? {}),
    quiesce: (args) => call("quiesce", args ?? {}),
    release: (args) => call("release", args ?? {}),
  });
}

/**
 * Lifecycle metadata journal: append-only JSONL under the
 * registry directory, fsync per entry, owner-only. This is
 * the supervisor/broker journal (spawn intent, approvals,
 * retirement) — deliberately a different file and namespace
 * from the registration-bound delivery journal under
 * bindings/<registrationId>/journal, which only the sidecar
 * writes. Entries are codes/ids/digests only; callers never
 * pass payloads or secrets (supervisor/broker contract).
 */
export function createLifecycleJournal({ stateRoot, guard, now }) {
  const dir = join(stateRoot, "registry");
  const path = join(dir, "lifecycle.jsonl");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(path)) {
    guard.publishFile(path, "");
  }
  guard.assertProtected(path, "file");
  return Object.freeze({
    path,
    append(entry) {
      guard.assertProtected(path, "file");
      const line = `${JSON.stringify({
        atMs: now ? now() : Date.now(), ...entry,
      })}\n`;
      const fd = fs.openSync(path, "a", 0o600);
      try {
        fs.writeSync(fd, line);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    },
  });
}

/**
 * Authenticated human-decision surface over the approval
 * broker. The broker's internal `authenticated` flag is not
 * a surface: this adapter requires a named human from the
 * configured allowlist, an exact single-use reference and an
 * explicit accept/decline, and writes nothing otherwise.
 * No Relay decision endpoint exists yet, so production
 * wiring exposes this object to the future decision surface
 * and nothing calls it automatically — approvals expire to
 * decline in the broker, never auto-approve.
 */
export function createHumanDecisionAdapter({
  supervisor, allowedHumanIds = [],
}) {
  const allowed = new Set(allowedHumanIds);
  return Object.freeze({
    decide({ reference, decision, humanId } = {}) {
      if (!isNonEmptyString(humanId) || !allowed.has(humanId)) {
        return { ok: false, code: "decision_human_unauthenticated" };
      }
      if (!isNonEmptyString(reference) ||
          !["accept", "decline"].includes(decision)) {
        return { ok: false, code: "decision_reference_invalid" };
      }
      const broker = supervisor?.broker;
      if (!broker?.decide) {
        return { ok: false, code: "decision_broker_unavailable" };
      }
      return broker.decide({
        reference, decision, authenticated: true, decidedBy: humanId,
      });
    },
  });
}


/**
 * Default rollout/process observation reader: the existing
 * qualified helper transport, observation ops only. Without a
 * qualified helper pin there is no reader and delivery stays
 * unavailable; sendIfLoaded is never delegated to the helper.
 */
export function createDefaultRolloutReader({ cfg, getRecord, now }) {
  const owned = cfg.ownedRuntime;
  const helper = owned.helper;
  if (!helper?.qualified) return null;
  let transport = null;
  const build = () => {
    if (!transport) {
      const record = getRecord();
      transport = new HelperNativeTransport({
        helperPath: helper.path,
        codexHome: owned.codexHome,
        codexExecutable: owned.executable,
        workspaceCwd: owned.cwd,
        rolloutPath: helper.rolloutPath,
        homeIdentity: owned.homeIdentity,
        pid: record?.child?.pid ?? 1,
        expectedProcess: {
          startTime: record?.child?.creationIdentity ?? "",
          executable: owned.executable,
        },
        qualified: true,
        helperSha256: helper.sha256,
        observedDescribe: null,
        now,
      });
    }
    return transport;
  };
  return Object.freeze({
    rolloutState: (a) => build().rolloutState(a),
    observeReceipt: (a) => build().observeReceipt(a),
    verifyProcess: (a) => build().verifyProcess(a),
    readThread: (a) => build().readThread(a),
  });
}

/**
 * Real journal genesis for finalizeBinding: Journal.open with
 * provisionNewJournal in the fresh per-registration namespace,
 * through the guard's durability/inspector binding, then
 * close. The delivery journal is thereafter owned by the
 * composition/sidecar only.
 */
export function createJournalInitializer({ guard, now }) {
  return {
    initialize({ journalDir, anchorPath, registrationId }) {
      const { Journal } = requireJournal();
      const journal = Journal.open({
        dir: journalDir,
        registrationId,
        continuityAnchorPath: anchorPath,
        provisionNewJournal: true,
        nowMs: now,
        ...(guard.durability ? { durability: guard.durability } : {}),
        ...(guard.inspector ? { inspector: guard.inspector } : {}),
        guard: {
          platform: guard.windows ? "windows" : "posix",
          ...(guard.aclPolicy ? { aclPolicy: guard.aclPolicy } : {}),
        },
      });
      const journalId = journal.journalId;
      journal.close();
      return { journalId };
    },
  };
}
