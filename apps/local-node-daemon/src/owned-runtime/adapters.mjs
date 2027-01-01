// Real owned-runtime adapters over existing server machinery
// (PR #133 finding 1): bounded-grant registrar against the
// Relay registration API (ADR-0048 launchId idempotency), Pool
// lease client (pool-lease-client.mjs, real /api/v1/leases/*
// wire; quiesce is local, Pool has no such endpoint),
// lifecycle metadata journal (distinct from the
// registration-bound delivery journal), and the authenticated
// human-decision surface over the approval broker. Every
// default fails closed: no grant, no Pool endpoint/credential
// or no authenticated human means refusal, never a substitute.
import fs from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { resolveCredentialRef } from "../launcher/credential-ref.mjs";
import { createQualifiedHelperReader }
  from "./helper-bridge.mjs";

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
            accountHomeIdentity: requested?.accountHomeIdentity ??
              owned.accountHomeIdentity,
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
 * Pool lease client: the real Pool wire client lives in
 * pool-lease-client.mjs (normalized /api/v1/leases/* shapes,
 * ADR-0021); re-exported here so wiring keeps one import
 * surface. No fabricated binding/epoch echo, no invented
 * quiesce endpoint.
 */
export { createPoolLeaseClient } from "./pool-lease-client.mjs";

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
  // Registry dir through the protected boundary (finding 6):
  // on Windows it is created with the protected DACL or the
  // guard fails closed, never plain mkdir first.
  guard.ensureProtectedDir(dir);
  if (!fs.existsSync(path)) {
    guard.publishFile(path, "");
  }
  guard.assertProtected(path, "file");
  return Object.freeze({
    path,
    append(entry) {
      const line = `${JSON.stringify({
        atMs: now ? now() : Date.now(), ...entry,
      })}\n`;
      // Guarded boundary append: Windows goes through the
      // durability binding's handle-based appendAndFlush,
      // never a plain fs append after assertProtected.
      guard.appendFile(path, line);
    },
  });
}

/**
 * Authenticated human-decision surface over the approval
 * broker (PR #133 finding 9). A self-declared humanId in an
 * allowlist authenticates nobody: production is explicitly
 * unavailable until the receiving boundary injects
 * `authenticateDecision`, which verifies the caller's
 * credential/session and authorizes the exact live reference.
 * Filling in a name never enables it, and nothing here
 * auto-approves: without an authenticator every decision
 * returns human_decision_unavailable and writes nothing, so
 * held approvals expire to decline in the broker.
 *
 * Authenticator contract (boundary-owned, trusted code):
 *   authenticateDecision({reference, decision, answers,
 *     permissions, binding, credential}) ->
 *     {authenticated:true, authorized:true, humanId, reference}
 * The result must name the same reference and an allowlisted
 * human; answers/permissions and the exact binding fields are
 * forwarded to the broker unchanged.
 */
export function createHumanDecisionAdapter({
  supervisor, allowedHumanIds = [], authenticateDecision = null,
}) {
  const allowed = new Set(allowedHumanIds);
  const available = typeof authenticateDecision === "function" &&
    allowed.size > 0;
  return Object.freeze({
    available,
    code: available ? null : "human_decision_unavailable",
    async decide(input = {}) {
      if (!available) {
        return { ok: false, code: "human_decision_unavailable",
          wrote: false };
      }
      const { reference, decision, answers = null,
        permissions = null, credential = null } = input;
      if (!isNonEmptyString(reference) ||
          !["accept", "decline"].includes(decision)) {
        return { ok: false, code: "decision_reference_invalid",
          wrote: false };
      }
      const binding = {};
      for (const key of ["launchId", "threadId", "turnId",
        "requestId", "method"]) {
        if (input[key] !== undefined) binding[key] = input[key];
      }
      let verdict;
      try {
        verdict = await authenticateDecision({
          reference, decision, answers, permissions, binding,
          credential,
        });
      } catch {
        return { ok: false, code: "decision_human_unauthenticated",
          wrote: false };
      }
      if (verdict?.authenticated !== true ||
          verdict?.authorized !== true ||
          verdict?.reference !== reference ||
          !isNonEmptyString(verdict?.humanId) ||
          !allowed.has(verdict.humanId) ||
          (input.humanId !== undefined &&
            input.humanId !== verdict.humanId)) {
        return { ok: false, code: "decision_human_unauthenticated",
          wrote: false };
      }
      const broker = supervisor?.broker;
      if (!broker?.decide) {
        return { ok: false, code: "decision_broker_unavailable",
          wrote: false };
      }
      return broker.decide({
        reference, decision, answers, permissions, ...binding,
        authenticated: true, decidedBy: verdict.humanId,
        authContext: { humanId: verdict.humanId, reference },
      });
    },
  });
}

/**
 * Default rollout/process observation reader: the qualified
 * helper, observation ops only, qualified by observed
 * describe and executed off the supervisor event loop
 * (helper-bridge.mjs). Without a helper pin recorded qualified
 * there is no reader and delivery stays unavailable; with one,
 * the reader still reports available:false until digest +
 * describe observation passes. sendIfLoaded is never
 * delegated to the helper.
 */
export function createDefaultRolloutReader({
  cfg, getRecord, now, env, platform,
  qualifyTimeoutMs, opTimeoutMs, workerFactory,
}) {
  const helper = cfg.ownedRuntime.helper;
  if (!helper?.qualified) return null;
  return createQualifiedHelperReader({
    cfg, getRecord, now, env, platform,
    qualifyTimeoutMs, opTimeoutMs, workerFactory,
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
