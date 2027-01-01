// Narrow real-Relay connection config: exactly one recipient agent and
// one route (ADR-0040, activation ADR-0041). Modes are
// disabled|shadow|single_route and the default is disabled: enabling
// is an explicit operator act (enabled:true plus a non-disabled mode).
// Config is versioned (version:1; the production entrypoint requires
// the field, in-code legacy callers default to 1), unknown fields are
// rejected at every level, and secrets are referenced by
// environment-variable NAME only — never stored or printed.
import { validateCompositionConfig } from "./composition-config.mjs";
import { validateGatekeeperConfig } from "./gatekeeper-config.mjs";
import { validateOwnedRuntimeConfig } from "../owned-runtime/config.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

export const DAEMON_MODES = Object.freeze(["disabled", "shadow", "single_route"]);
export const SHADOW_DEFAULTS = Object.freeze({
  senderAgentIds: Object.freeze([]),
  intervalMs: 60000,
  maxBackoffMs: 300000,
  maxConsecutiveErrors: 5,
  jitterMs: 1000,
  maxSnapshotAgeMs: 120000,
});

function fail(code) { const e = new TypeError(code); e.code = code; throw e; }

function intIn(value, fallback, min, max, code) {
  const v = value ?? fallback;
  if (!Number.isInteger(v) || v < min || v > max) fail(code);
  return v;
}

function validateShadow(raw) {
  if (raw === undefined) return SHADOW_DEFAULTS;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("relay_config_shadow_invalid");
  const allowed = new Set(Object.keys(SHADOW_DEFAULTS));
  for (const k of Object.keys(raw)) if (!allowed.has(k)) fail("relay_config_unknown_field");
  const senderAgentIds = raw.senderAgentIds ?? [];
  if (!Array.isArray(senderAgentIds) || senderAgentIds.length > 16 ||
      senderAgentIds.some((id) => !UUID.test(id ?? "")) ||
      new Set(senderAgentIds.map((id) => id.toLowerCase())).size !== senderAgentIds.length) {
    fail("relay_config_shadow_sender_scope_invalid");
  }
  const shadow = Object.freeze({
    senderAgentIds: Object.freeze([...senderAgentIds]),
    intervalMs: intIn(raw.intervalMs, 60000, 1000, 3600000, "relay_config_shadow_invalid"),
    maxBackoffMs: intIn(raw.maxBackoffMs, 300000, 1000, 3600000, "relay_config_shadow_invalid"),
    maxConsecutiveErrors: intIn(raw.maxConsecutiveErrors, 5, 1, 100, "relay_config_shadow_invalid"),
    jitterMs: intIn(raw.jitterMs, 1000, 0, 60000, "relay_config_shadow_invalid"),
    maxSnapshotAgeMs: intIn(raw.maxSnapshotAgeMs, 120000, 1000, 3600000, "relay_config_shadow_invalid"),
  });
  if (shadow.maxBackoffMs < shadow.intervalMs) fail("relay_config_shadow_invalid");
  return shadow;
}

export function validateRelayConfig(raw, env = process.env) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("relay_config_invalid");
  const allowed = new Set(["version","enabled","mode","baseUrl","recipientAgentId","registrationId","agentTokenEnv","nodeTokenEnv","timeoutMs","shadow","stateDir","composition","gatekeeper","ownedRuntime"]);
  for (const k of Object.keys(raw)) if (!allowed.has(k)) fail("relay_config_unknown_field");
  const version = raw.version ?? 1;
  if (version !== 1) fail("relay_config_version_unsupported");
  // Default is disabled. Legacy in-code callers that set only
  // enabled:true keep the old shadow default; the production
  // entrypoint requires an explicit mode in the config file.
  const mode = raw.mode ?? (raw.enabled === true ? "shadow" : "disabled");
  if (!DAEMON_MODES.includes(mode)) fail("relay_config_mode_invalid");
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") fail("relay_config_invalid");
  // Contradictory operator intent fails closed instead of guessing.
  if (raw.enabled === true && mode === "disabled") fail("relay_config_mode_disabled_but_enabled");
  const enabled = raw.enabled === true;
  let url;
  try { url = new URL(raw.baseUrl); } catch { fail("relay_config_base_url_invalid"); }
  const local = ["localhost","127.0.0.1","::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) fail("relay_config_base_url_not_https");
  if (url.username || url.password || url.search || url.hash) fail("relay_config_base_url_unsafe");
  if (!UUID.test(raw.recipientAgentId ?? "")) fail("relay_config_recipient_invalid");
  if (raw.registrationId !== undefined && raw.registrationId !== null && !UUID.test(raw.registrationId)) fail("relay_config_registration_invalid");
  for (const f of ["agentTokenEnv","nodeTokenEnv"]) {
    if (raw[f] !== undefined && !ENV_NAME.test(raw[f])) fail("relay_config_token_env_invalid");
  }
  if (raw.stateDir !== undefined && (typeof raw.stateDir !== "string" || raw.stateDir.trim() === "")) {
    fail("relay_config_state_dir_invalid");
  }
  const timeoutMs = intIn(raw.timeoutMs, 15000, 1000, 60000, "relay_config_timeout_invalid");
  const cfg = Object.freeze({
    version, enabled, mode, baseUrl: url.toString().replace(/\/$/,""),
    recipientAgentId: raw.recipientAgentId,
    registrationId: raw.registrationId ?? null,
    agentTokenEnv: raw.agentTokenEnv ?? "KANSO_RELAY_AGENT_TOKEN",
    nodeTokenEnv: raw.nodeTokenEnv ?? "KANSO_RELAY_NODE_TOKEN",
    timeoutMs,
    shadow: validateShadow(raw.shadow),
    stateDir: raw.stateDir ?? null,
    // Explicit versioned composition boundary for single_route
    // (AC-03); null when undeclared, in which case single_route
    // refuses composition_config_missing before any claim.
    composition: validateCompositionConfig(raw.composition, {
      recipientAgentId: raw.recipientAgentId,
      registrationId: raw.registrationId ?? null,
    }),
    // One-claim gatekeeper budget (plan v3 §1); null when
    // undeclared. Declaring it pins run/sender/epoch/deadline and
    // the claim path then refuses to run ungated.
    gatekeeper: validateGatekeeperConfig(raw.gatekeeper, {
      mode,
      recipientAgentId: raw.recipientAgentId,
      registrationId: raw.registrationId ?? null,
    }),
    // Owned-runtime staged path (plan v0.5 §7); null keeps the
    // pre-bound single_route/shadow behaviour exactly.
    ownedRuntime: validateOwnedRuntimeConfig(raw.ownedRuntime),
  });
  if (enabled && mode === "shadow" && cfg.shadow.senderAgentIds.length === 0) {
    fail("relay_config_shadow_sender_scope_required");
  }
  if (enabled && !cfg.composition?.launcher) {
    // Fail closed before any network call if credentials are absent.
    // With a launcher object, credentials resolve by reference
    // (env name or DPAPI file) in the production builder instead,
    // which fails closed with credential_reference_unresolved.
    if (!env[cfg.agentTokenEnv]) fail("relay_agent_token_missing");
    if (mode === "single_route" && cfg.registrationId && !env[cfg.nodeTokenEnv]) fail("relay_node_token_missing");
  }
  return cfg;
}
export function tokenFromEnv(cfg, kind, env = process.env) {
  const name = kind === "node" ? cfg.nodeTokenEnv : cfg.agentTokenEnv;
  const value = env[name];
  if (!value) fail(kind === "node" ? "relay_node_token_missing" : "relay_agent_token_missing");
  return value;
}
