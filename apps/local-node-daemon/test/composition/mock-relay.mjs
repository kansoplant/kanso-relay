// DTO-faithful mock Relay (fetch level, simulated, no network).
import { createHash } from "node:crypto";
import {
  IDS, confirmDisposition, deferAttempt, fenceStatus,
  outstandingCheck, shadowSummary,
} from "./mock-relay-gates.mjs"; // Step E gate endpoints (ES-21 split)

export { IDS } from "./mock-relay-gates.mjs";
export const CONTENT_CIPHERTEXT = Buffer.from("ciphertext-fixture-v1");
const sha256Hex = (v) => createHash("sha256").update(v).digest("hex");
export function serverDigestFor({ messageId, deliveryId, attemptId, recipientId }) {
  return sha256Hex([
    "kanso-delivery-payload-v1", messageId, deliveryId, attemptId,
    recipientId, sha256Hex(CONTENT_CIPHERTEXT),
  ].join("|"));
}
export function evidenceHashFor(e) {
  return sha256Hex(JSON.stringify([
    e.kind, e.admissionId, e.commandId, e.registrationId,
    e.sessionGeneration, e.routeEpoch, e.providerKind,
    sha256Hex(e.providerSessionRef),
    e.providerThreadRef ? sha256Hex(e.providerThreadRef) : null,
    sha256Hex(e.accountHomeIdentity), e.payloadDigest,
    e.observedAt ?? null, e.outcomeDetailCode, e.sideEffect,
  ]));
}

let counter = 0;
export function uuidLike() {
  counter += 1;
  const tail = String(counter).padStart(12, "0");
  return `00000000-0000-4000-8000-${tail}`;
}

export class FakeClock {
  constructor(startMs = Date.parse("2026-12-29T00:00:00.000Z")) {
    this.t = startMs;
  }
  now = () => this.t;
  advance(ms) { this.t += ms; return this.t; }
  iso(ms = this.t) { return new Date(ms).toISOString(); }
}

const err = (status, code, details) => ({
  status,
  body: { error: { code, message: code, ...(details ? { details } : {}) } },
});
const ok = (body) => ({ status: 200, body });

export class MockRelay {
  constructor({ clock }) {
    this.clock = clock;
    this.entries = new Map();
    this.attempts = new Map();
    this.evidence = new Map();
    this.calls = [];
    this.agentToken = "agent-token";
    this.nodeToken = "kn_node-token";
    this.nodeRevoked = false;
    this.registrationActive = true;
    this.routeEpoch = 2;
    this.sessionGeneration = 7;
    this.providerSessionRef = "provider-session-1";
    this.providerThreadRef = null; // null: no stored thread hash (G6)
    this.accountHomeIdentity = "acct-home-a";
    this.leaseSeconds = 300;
    this.dropNext = {}; // 'commit-drop'/'drop' scripting, once per key
    this.hooks = {};
    this.fence = null; // Step E gate state (simulated)
    this.journalAnchor = null;
    this.dispositions = new Map();
    this.registrationGeneration = 3;

  }

  seedMessage(text = "simulated payload") {
    const entry = {
      id: uuidLike(), messageId: uuidLike(),
      recipientAgentId: IDS.recipientId, recipientHandle: "codex",
      status: "pending", batchId: null, claimedBy: null,
      claimedAt: null, leasedUntil: null, attemptCount: 0,
      renewalCount: 0, nextRetryAt: null, ackedAt: null,
      createdAt: this.clock.iso(), text,
    };
    this.entries.set(entry.id, entry);
    return entry;
  }

  count(method, pathPart) {
    return this.calls.filter(
      (c) => c.method === method && c.path.includes(pathPart)).length;
  }

  fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const method = options.method ?? "GET";
    const body = options.body ? JSON.parse(options.body) : {};
    const auth = options.headers?.authorization ?? "";
    this.calls.push({ method, path: parsed.pathname, body });
    const route = this.#route(method, parsed, body, auth);
    const dropKey = route.dropKey;
    if (dropKey && this.dropNext[dropKey] === "drop") {
      delete this.dropNext[dropKey];
      throw new TypeError("fetch failed");
    }
    const result = route.run();
    if (dropKey && this.dropNext[dropKey] === "commit-drop") {
      delete this.dropNext[dropKey];
      throw new TypeError("fetch failed");
    }
    return {
      ok: result.status >= 200 && result.status < 300,
      status: result.status,
      json: async () => result.body,
    };
  };

  #route(method, parsed, body, auth) {
    const path = parsed.pathname;
    const agent = auth === `Bearer ${this.agentToken}`;
    const node = auth === `Bearer ${this.nodeToken}`;
    const needAgent = () => agent ? null : err(401, "UNAUTHORIZED");
    const needNode = () => {
      if (!node) return err(401, "UNAUTHORIZED");
      if (this.nodeRevoked) {
        return err(403, "FORBIDDEN", { code: "registration_revoked" });
      }
      return null;
    };
    if (method === "GET" && path === "/health") {
      return { run: () => ok({ status: "ok", database: "ok" }) };
    }
    if (method === "POST" && path === "/queue/claim") {
      return { dropKey: "claim", run: () => needAgent() ?? this.#claim(body) };
    }
    if (method === "POST" && path === "/queue/ack") {
      return { dropKey: "ack", run: () => needAgent() ?? this.#ack(body) };
    }
    if (method === "POST" && path === "/queue/renew") {
      return { run: () => needAgent() ?? this.#renew(body) };
    }
    if (method === "GET" && path === "/queue") {
      return { run: () => needAgent() ?? ok({
        items: [...this.entries.values()]
          .filter((e) => e.status === "pending")
          .map((e) => ({ id: e.id })),
        total: [...this.entries.values()]
          .filter((e) => e.status === "pending").length,
      }) };
    }
    if (method === "GET" && path === "/queue/mailbox-fence") {
      return { run: () => needAgent() ?? fenceStatus(this) };
    }
    if (method === "GET" && path === "/queue/shadow-summary") {
      return { run: () => needAgent() ?? shadowSummary(this, parsed) };
    }
    if (method === "POST" && path === "/node/outstanding-check") {
      return { run: () => needNode() ?? outstandingCheck(this, body) };
    }
    const defer = path.match(
      /^\/deliveries\/([^/]+)\/attempts\/([^/]+)\/defer$/);
    if (defer && method === "POST") {
      return {
        dropKey: "defer",
        run: () => needNode() ?? deferAttempt(this, defer[1], defer[2], body),
      };
    }
    const confirm = path.match(
      /^\/deliveries\/([^/]+)\/attempts\/([^/]+)\/disposition-confirm$/);
    if (confirm && method === "POST") {
      return {
        dropKey: "confirm",
        run: () => needNode() ?? confirmDisposition(this, confirm[1], confirm[2], body),
      };
    }
    const delivery = path.match(/^\/deliveries\/([^/]+)$/);
    if (method === "GET" && delivery) {
      return { run: () => needAgent() ?? this.#deliveryStatus(delivery[1]) };
    }
    const admission = path.match(
      /^\/deliveries\/([^/]+)\/attempts\/([^/]+)\/admission$/);
    if (admission && method === "POST") {
      return {
        dropKey: "admission",
        run: () => needNode() ?? this.#admission(admission[1], admission[2], body),
      };
    }
    if (admission && method === "GET") {
      return {
        run: () => needNode() ??
          this.#lookup(admission[1], admission[2], parsed.searchParams.get("commandId")),
      };
    }
    const evidence = path.match(
      /^\/deliveries\/([^/]+)\/attempts\/([^/]+)\/evidence$/);
    if (evidence && method === "POST") {
      return {
        dropKey: "evidence",
        run: () => needNode() ?? this.#evidence(evidence[1], evidence[2], body),
      };
    }
    return { run: () => err(404, "NOT_FOUND") };
  }

  #expireSweep() {
    const now = this.clock.now();
    for (const attempt of this.attempts.values()) {
      const entry = this.entries.get(attempt.deliveryId);
      if (!entry || entry.status !== "claimed" ||
          !entry.leasedUntil || Date.parse(entry.leasedUntil) > now) continue;
      if (attempt.evidenceState === "admitted" && !attempt.closedAt) {
        attempt.evidenceState = "in_doubt";
        attempt.outcomeCode = "lease_expired_after_admission";
      } else if (attempt.evidenceState === "not_admitted" && !attempt.closedAt) {
        attempt.closedAt = this.clock.iso();
        attempt.outcomeCode = "lease_expired_before_admission";
        entry.status = "pending";
        entry.batchId = null;
        entry.leasedUntil = null;
      }
    }
  }

  #blocking(entryId) {
    return [...this.attempts.values()].some((a) =>
      a.deliveryId === entryId &&
      (((a.evidenceState === "admitted" || a.evidenceState === "in_doubt") &&
        !a.closedAt) || a.evidenceState === "accepted_to_session"));
  }

  #claim(body) {
    this.hooks.beforeClaim?.(body);
    this.#expireSweep();
    if (body.registrationId !== IDS.registrationId) {
      return err(409, "admission_conflict", { routeEpoch: this.routeEpoch });
    }
    const batchId = uuidLike();
    const leasedUntil = this.clock.iso(this.clock.now() + this.leaseSeconds * 1000);
    const entry = [...this.entries.values()]
      .filter((e) => e.status === "pending" && !this.#blocking(e.id) &&
        (!e.nextRetryAt || Date.parse(e.nextRetryAt) <= this.clock.now()))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    if (!entry) {
      return ok({
        batchId, leaseSeconds: this.leaseSeconds, leasedUntil,
        entries: [], messages: [], count: 0,
      });
    }
    entry.status = "claimed";
    entry.batchId = batchId;
    entry.claimedBy = IDS.recipientId;
    entry.claimedAt = this.clock.iso();
    entry.leasedUntil = leasedUntil;
    entry.attemptCount += 1;
    entry.renewalCount = 0;
    entry.nextRetryAt = null;
    const attemptNo = [...this.attempts.values()]
      .filter((a) => a.deliveryId === entry.id).length + 1;
    const attempt = {
      id: uuidLike(), deliveryId: entry.id, messageId: entry.messageId,
      recipientAgentId: IDS.recipientId, attemptNo,
      capabilityVersion: 1, routeMode: "admission_required",
      evidenceState: "not_admitted", registrationId: IDS.registrationId,
      nodeId: null, sessionGeneration: this.sessionGeneration,
      routeEpoch: this.routeEpoch, leaseId: batchId, commandId: null,
      payloadDigest: null, admissionId: null, admittedAt: null,
      outcomeCode: null, closedAt: null,
    };
    attempt.payloadDigest = serverDigestFor({
      messageId: entry.messageId, deliveryId: entry.id,
      attemptId: attempt.id, recipientId: IDS.recipientId,
    });
    this.attempts.set(attempt.id, attempt);
    const { text, ...entryDto } = entry;
    return ok({
      batchId, leaseSeconds: this.leaseSeconds, leasedUntil,
      entries: [{
        ...entryDto,
        deliveryAttempt: {
          attemptId: attempt.id, attemptNo, capabilityVersion: 1,
          routeMode: "admission_required", routeEpoch: attempt.routeEpoch,
          sessionGeneration: attempt.sessionGeneration,
          registrationId: IDS.registrationId, leaseId: batchId,
          payloadDigest: attempt.payloadDigest,
          messageId: entry.messageId, deliveryId: entry.id,
          nodeId: IDS.nodeId,
          registrationGeneration: this.registrationGeneration,
          accountHomeIdentityHash: sha256Hex(this.accountHomeIdentity),
          providerThreadRefHash: this.providerThreadRef
            ? sha256Hex(this.providerThreadRef) : null,
        },
      }],
      messages: [{
        id: entry.messageId, messageId: entry.messageId,
        threadId: "99999999-9999-4999-8999-999999999999",
        queueEntryId: entry.id, queueStatus: "claimed",
        text, schemaVersion: 1, parts: [], extensions: {},
      }],
      count: 1,
    });
  }

  #ack(body) {
    this.hooks.beforeAck?.(body);
    const acked = [];
    const missing = [];
    for (const entryId of body.entryIds ?? []) {
      const entry = this.entries.get(entryId);
      const accepted = [...this.attempts.values()].some((a) =>
        a.deliveryId === entryId &&
        a.evidenceState === "accepted_to_session");
      const live = entry?.leasedUntil &&
        Date.parse(entry.leasedUntil) > this.clock.now();
      if (entry && entry.status === "claimed" &&
          entry.batchId === body.batchId && (live || accepted)) {
        entry.status = "acked";
        entry.ackedAt = this.clock.iso();
        acked.push(entryId);
      } else {
        missing.push(entryId);
      }
    }
    return ok({ batchId: body.batchId, acked, missing });
  }

  #renew(body) {
    const entries = [...this.entries.values()]
      .filter((e) => e.batchId === body.batchId);
    if (entries.length === 0) return err(404, "NOT_FOUND");
    const attempt = [...this.attempts.values()]
      .find((a) => a.leaseId === body.batchId);
    if (attempt && attempt.routeEpoch !== this.routeEpoch) {
      return err(409, "stale_epoch");
    }
    const renewed = [];
    const notRenewable = [];
    const leasedUntil = this.clock.iso(this.clock.now() + this.leaseSeconds * 1000);
    for (const entry of entries) {
      if (entry.status !== "claimed" ||
          Date.parse(entry.leasedUntil) <= this.clock.now() ||
          entry.renewalCount >= 10) {
        notRenewable.push(entry.id);
      } else {
        entry.leasedUntil = leasedUntil;
        entry.renewalCount += 1;
        renewed.push(entry.id);
      }
    }
    if (renewed.length === 0) return err(422, "UNPROCESSABLE_ENTITY");
    return ok({
      batchId: body.batchId, leaseSeconds: this.leaseSeconds,
      leasedUntil, renewed, notRenewable,
    });
  }

  #permission(entry, attempt) {
    const now = this.clock.now();
    const denied = (denialCode) => ({
      allowed: false, checkedAt: this.clock.iso(),
      validUntil: null, denialCode,
    });
    if (attempt.evidenceState === "in_doubt") return denied("in_doubt_hold");
    if (attempt.closedAt || attempt.evidenceState !== "admitted") {
      return denied("admission_conflict");
    }
    if (entry.status !== "claimed" || entry.batchId !== attempt.leaseId) {
      return denied("admission_conflict");
    }
    if (!entry.leasedUntil || Date.parse(entry.leasedUntil) <= now) {
      return denied("lease_expired");
    }
    if (!this.registrationActive || this.nodeRevoked) {
      return denied("registration_revoked");
    }
    if (attempt.sessionGeneration !== this.sessionGeneration) {
      return denied("stale_generation");
    }
    if (attempt.routeEpoch !== this.routeEpoch) return denied("stale_epoch");
    return {
      allowed: true, checkedAt: this.clock.iso(),
      validUntil: entry.leasedUntil, denialCode: null,
    };
  }

  #grant(attempt, entry, idempotentReplay) {
    return {
      admissionId: attempt.admissionId,
      evidenceState: attempt.evidenceState,
      admittedAt: attempt.admittedAt,
      idempotentReplay,
      injectPermission: this.#permission(entry, attempt),
      binding: {
        recipientAgentId: attempt.recipientAgentId,
        deliveryId: attempt.deliveryId,
        attemptId: attempt.id,
        attemptNo: attempt.attemptNo,
        nodeId: attempt.nodeId,
        registrationId: attempt.registrationId,
        sessionGeneration: attempt.sessionGeneration,
        routeEpoch: attempt.routeEpoch,
        leaseId: attempt.leaseId,
        commandId: attempt.commandId,
        payloadDigest: attempt.payloadDigest,
        capabilityVersion: attempt.capabilityVersion,
        messageId: attempt.messageId,
        registrationGeneration: this.registrationGeneration,
        accountHomeIdentityHash: sha256Hex(this.accountHomeIdentity),
        providerThreadRefHash: this.providerThreadRef
          ? sha256Hex(this.providerThreadRef) : null,
      },
    };
  }

  #admission(deliveryId, attemptId, body) {
    this.hooks.beforeAdmission?.(body);
    const entry = this.entries.get(deliveryId);
    const attempt = this.attempts.get(attemptId);
    if (!entry || !attempt || attempt.deliveryId !== deliveryId) {
      return err(404, "NOT_FOUND");
    }
    if (attempt.commandId) {
      if (attempt.commandId !== body.commandId) {
        return err(409, attempt.evidenceState === "in_doubt"
          ? "in_doubt_hold" : "admission_conflict",
          { evidenceState: attempt.evidenceState });
      }
      const matches = attempt.nodeId === IDS.nodeId &&
        attempt.registrationId === body.registrationId &&
        attempt.sessionGeneration === body.sessionGeneration &&
        attempt.routeEpoch === body.routeEpoch &&
        attempt.leaseId === body.leaseId &&
        attempt.payloadDigest === body.payloadDigest &&
        attempt.capabilityVersion === body.capabilityVersion;
      if (!matches) return err(409, "binding_mismatch");
      const permission = this.#permission(entry, attempt);
      if (!permission.allowed) {
        return err(409, permission.denialCode, {
          evidenceState: attempt.evidenceState,
          injectPermission: permission,
          historicalGrant: this.#grant(attempt, entry, true),
        });
      }
      return ok(this.#grant(attempt, entry, true));
    }
    const otherCommand = [...this.attempts.values()]
      .some((a) => a.commandId === body.commandId);
    if (otherCommand) return err(409, "admission_conflict");
    if (attempt.closedAt || attempt.evidenceState !== "not_admitted") {
      return err(409, "admission_conflict");
    }
    if (entry.status !== "claimed" || entry.batchId !== attempt.leaseId) {
      return err(409, "admission_conflict");
    }
    if (Date.parse(entry.leasedUntil) <= this.clock.now()) {
      return err(409, "lease_expired");
    }
    if (body.capabilityVersion !== attempt.capabilityVersion) {
      return err(409, "capability_mismatch");
    }
    if (body.registrationId !== attempt.registrationId ||
        body.leaseId !== attempt.leaseId ||
        body.payloadDigest !== attempt.payloadDigest) {
      return err(409, "binding_mismatch");
    }
    if (body.routeEpoch !== attempt.routeEpoch) return err(409, "stale_epoch");
    if (body.sessionGeneration !== attempt.sessionGeneration) {
      return err(409, "stale_generation");
    }
    if (!this.registrationActive) return err(409, "registration_revoked");
    if (body.journalAnchor) this.journalAnchor = body.journalAnchor;
    attempt.evidenceState = "admitted";
    attempt.admissionId = uuidLike();
    attempt.admittedAt = this.clock.iso();
    attempt.commandId = body.commandId;
    attempt.nodeId = IDS.nodeId;
    return ok(this.#grant(attempt, entry, false));
  }

  #lookup(deliveryId, attemptId, commandId) {
    const entry = this.entries.get(deliveryId);
    const attempt = this.attempts.get(attemptId);
    if (!entry || !attempt || attempt.deliveryId !== deliveryId ||
        attempt.nodeId !== IDS.nodeId ||
        attempt.commandId !== commandId || !attempt.admissionId) {
      return err(404, "NOT_FOUND");
    }
    return ok(this.#grant(attempt, entry, true));
  }

  #evidence(deliveryId, attemptId, body) {
    this.hooks.beforeEvidence?.(body);
    const entry = this.entries.get(deliveryId);
    const attempt = this.attempts.get(attemptId);
    if (!entry || !attempt || attempt.deliveryId !== deliveryId) {
      return err(404, "NOT_FOUND");
    }
    if (attempt.nodeId !== IDS.nodeId) {
      return err(409, body.kind === "accepted_to_session"
        ? "receipt_insufficient" : "binding_mismatch");
    }
    const hash = evidenceHashFor(body);
    const key = `${attemptId}:${body.evidenceId}`;
    const existing = this.evidence.get(key);
    if (existing) {
      if (existing.hash !== hash) return err(409, "evidence_conflict");
      return ok({ ...existing.result, idempotentReplay: true });
    }
    const mismatches = [];
    if (attempt.admissionId !== body.admissionId) mismatches.push("admission");
    if (attempt.commandId !== body.commandId) mismatches.push("command");
    if (attempt.registrationId !== body.registrationId) mismatches.push("registration");
    if (attempt.payloadDigest !== body.payloadDigest) mismatches.push("payloadDigest");
    if (attempt.routeEpoch !== body.routeEpoch) mismatches.push("routeEpoch");
    if (attempt.sessionGeneration !== body.sessionGeneration) mismatches.push("sessionGeneration");
    if (body.providerKind !== "codex") mismatches.push("providerKind");
    if (body.providerSessionRef !== this.providerSessionRef) mismatches.push("providerSessionRef");
    if (this.providerThreadRef !== null &&
        body.providerThreadRef !== this.providerThreadRef) mismatches.push("providerThreadRef");
    if (body.accountHomeIdentity !== this.accountHomeIdentity) mismatches.push("accountHomeIdentity");
    if (mismatches.length > 0) {
      return err(409, body.kind === "accepted_to_session"
        ? "receipt_insufficient" : "binding_mismatch", { mismatches });
    }
    const target = {
      accepted_to_session: "accepted_to_session",
      refused_before_inject: "refused_before_inject",
      failed_definite: "failed_definite",
      in_doubt_report: "in_doubt",
    }[body.kind];
    if (body.kind === "accepted_to_session" && body.sideEffect !== "accepted") {
      return err(409, "receipt_insufficient");
    }
    if ((body.kind === "refused_before_inject" ||
        body.kind === "failed_definite") && body.sideEffect !== "none") {
      return err(409, "receipt_insufficient");
    }
    const allowed = {
      admitted: ["accepted_to_session", "refused_before_inject", "failed_definite", "in_doubt"],
      in_doubt: ["accepted_to_session", "refused_before_inject", "failed_definite", "in_doubt"],
      accepted_to_session: ["accepted_to_session"],
      refused_before_inject: ["refused_before_inject"],
      failed_definite: ["failed_definite"],
    }[attempt.evidenceState] ?? [];
    if (!allowed.includes(target)) return err(409, "evidence_conflict");
    if (attempt.evidenceState !== target) {
      attempt.evidenceState = target;
      attempt.outcomeCode = body.outcomeDetailCode;
      if (target !== "in_doubt") attempt.closedAt = this.clock.iso();
      if (target === "refused_before_inject" || target === "failed_definite") {
        if (entry.status === "claimed" && entry.batchId === attempt.leaseId) {
          entry.status = "pending";
          entry.batchId = null;
          entry.claimedBy = null;
          entry.leasedUntil = null;
          entry.nextRetryAt = this.clock.iso(this.clock.now() + 30_000);
        }
      }
    }
    const result = {
      evidenceId: body.evidenceId, attemptId, deliveryId,
      evidenceState: attempt.evidenceState,
      serverReceivedAt: this.clock.iso(),
      idempotentReplay: false, actorKind: "node",
    };
    this.evidence.set(key, { hash, body, result });
    return ok(result);
  }

  #deliveryStatus(deliveryId) {
    const entry = this.entries.get(deliveryId);
    if (!entry || entry.recipientAgentId !== IDS.recipientId) {
      return err(404, "NOT_FOUND");
    }
    const attempts = [...this.attempts.values()]
      .filter((a) => a.deliveryId === deliveryId)
      .sort((a, b) => a.attemptNo - b.attemptNo);
    const latest = attempts[attempts.length - 1];
    return ok({
      deliveryId, messageId: entry.messageId,
      recipientAgentId: entry.recipientAgentId,
      queueState: entry.status,
      batchId: entry.batchId,
      ackedAt: entry.ackedAt,
      attemptEvidenceState: latest ? latest.evidenceState : null,
      evidenceState: latest ? latest.evidenceState : "unknown_legacy",
      routeMode: "admission_required", routeEpoch: this.routeEpoch,
      disposition: null, hold: null,
      attempts: attempts.map((a) => ({
        attemptId: a.id, attemptNo: a.attemptNo,
        evidenceState: a.evidenceState,
        capabilityVersion: a.capabilityVersion,
        routeEpoch: a.routeEpoch, sessionGeneration: a.sessionGeneration,
        admittedAt: a.admittedAt, outcomeCode: a.outcomeCode,
        outcomeAt: null, closedAt: a.closedAt,
      })),
    });
  }
}
