// Metadata-only structured logging (ADR-0041). The logger is an
// allowlist, not a denylist: only the fields below can ever be
// emitted, string fields must match a safe token shape, and ids must
// be UUIDs. Secrets, message payloads, file paths, URLs and free
// text handed to log() are dropped, never redacted-after-the-fact.
const SAFE_TOKEN = /^[a-z][a-z0-9_]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_FIELDS = [
  "event", "state", "code", "mode", "command", "exactRunReady",
];
const BOOLEAN_FIELDS = ["enabled", "launcher", "outstandingCheckCalled"];
const MAX_BLOCKERS = 32;
const ID_FIELDS = [
  "registrationId", "recipientAgentId", "entryId", "gatekeeperRunId",
];
const NUMBER_FIELDS = [
  "pending", "claimed", "deadLetter", "latencyMs",
  "consecutiveErrors", "observations", "version", "pid",
];

export function metadataLine(fields = {}, now = new Date()) {
  const out = { ts: now.toISOString() };
  for (const f of TOKEN_FIELDS) {
    if (typeof fields[f] === "string" && SAFE_TOKEN.test(fields[f])) out[f] = fields[f];
  }
  for (const f of ID_FIELDS) {
    if (typeof fields[f] === "string" && UUID.test(fields[f])) out[f] = fields[f];
  }
  for (const f of NUMBER_FIELDS) {
    if (Number.isFinite(fields[f]) && fields[f] >= 0) out[f] = Math.round(fields[f]);
  }
  for (const f of BOOLEAN_FIELDS) {
    if (typeof fields[f] === "boolean") out[f] = fields[f];
  }
  // Blocker reason codes: bounded list, each entry must already
  // be a safe token; anything else is dropped, never sanitized
  // into a plausible-looking code.
  if (Array.isArray(fields.blockers)) {
    out.blockers = fields.blockers
      .filter((b) => typeof b === "string" && SAFE_TOKEN.test(b))
      .slice(0, MAX_BLOCKERS);
  }
  return JSON.stringify(out);
}

export function createLogger(write = (line) => process.stdout.write(`${line}\n`)) {
  return (fields) => write(metadataLine(fields));
}
