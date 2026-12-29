// Narrow real-Relay connection config: exactly one recipient agent and
// one route. Disabled by default; enabling is an explicit operator act.
// Secrets are referenced by environment-variable NAME only and are never
// stored in, or printed from, this config object.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

function fail(code) { const e = new TypeError(code); e.code = code; throw e; }

export function validateRelayConfig(raw, env = process.env) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("relay_config_invalid");
  const allowed = new Set(["enabled","mode","baseUrl","recipientAgentId","registrationId","agentTokenEnv","nodeTokenEnv","timeoutMs"]);
  for (const k of Object.keys(raw)) if (!allowed.has(k)) fail("relay_config_unknown_field");
  const enabled = raw.enabled === true;
  const mode = raw.mode ?? "shadow";
  if (!["shadow","single_route"].includes(mode)) fail("relay_config_mode_invalid");
  let url;
  try { url = new URL(raw.baseUrl); } catch { fail("relay_config_base_url_invalid"); }
  const local = ["localhost","127.0.0.1","::1"].includes(url.hostname);
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) fail("relay_config_base_url_not_https");
  if (url.username || url.password || url.search || url.hash) fail("relay_config_base_url_unsafe");
  if (!UUID.test(raw.recipientAgentId ?? "")) fail("relay_config_recipient_invalid");
  if (raw.registrationId !== undefined && !UUID.test(raw.registrationId)) fail("relay_config_registration_invalid");
  for (const f of ["agentTokenEnv","nodeTokenEnv"]) {
    if (raw[f] !== undefined && !ENV_NAME.test(raw[f])) fail("relay_config_token_env_invalid");
  }
  const timeoutMs = raw.timeoutMs ?? 15000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60000) fail("relay_config_timeout_invalid");
  const cfg = Object.freeze({
    enabled, mode, baseUrl: url.toString().replace(/\/$/,""),
    recipientAgentId: raw.recipientAgentId,
    registrationId: raw.registrationId ?? null,
    agentTokenEnv: raw.agentTokenEnv ?? "KANSO_RELAY_AGENT_TOKEN",
    nodeTokenEnv: raw.nodeTokenEnv ?? "KANSO_RELAY_NODE_TOKEN",
    timeoutMs,
  });
  if (enabled) {
    // Fail closed before any network call if credentials are absent.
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
