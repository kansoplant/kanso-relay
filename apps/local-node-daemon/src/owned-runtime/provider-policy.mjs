// Owned-child provider policy mapping + effective-facts
// validation (PR #133 finding 2, ADR-0050). The configured
// policy {sandbox, approval, networkAccess, mcpServers,
// hookTrust} is applied in full at thread/start using the Codex
// app-server schema (approvalPolicy + sandbox mode + config
// overrides), then proven from what the provider reports back.
// Wire casing differs by direction (PR #133 finding 4): the
// thread/start request `sandbox` is the app-server SandboxMode
// enum, kebab-case ("read-only" | "workspace-write" |
// "danger-full-access", per the generated app-server schema),
// while the effective-facts response reports a SandboxPolicy
// object whose `type` tag is camelCase ("readOnly" |
// "workspaceWrite" | "dangerFullAccess"). Internal policy stays
// camelCase; only the request mapping translates, and effective
// facts accept either casing strictly (known values only),
// normalised back to the internal form.
// thread/start effective model/cwd/approval/sandbox, config/read
// effective config, mcpServerStatus/list enabled set and
// hooks/list trust. Configured values are never relabelled
// observed: any missing or mismatching effective fact is a
// coded blocker and the launch fails closed.

export const SANDBOX_MODES = Object.freeze([
  "readOnly", "workspaceWrite", "dangerFullAccess",
]);
// Internal mode -> thread/start request SandboxMode wire value.
export const SANDBOX_WIRE_MODES = Object.freeze({
  readOnly: "read-only",
  workspaceWrite: "workspace-write",
  dangerFullAccess: "danger-full-access",
});
const SANDBOX_FROM_WIRE = Object.freeze(Object.fromEntries(
  Object.entries(SANDBOX_WIRE_MODES).map(([k, v]) => [v, k])));
export const APPROVAL_POLICIES = Object.freeze([
  "untrusted", "on-failure", "on-request", "never",
]);
const MCP_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HOOK_TRUST = Object.freeze(["trusted", "untrusted", "managed"]);

function fail(code) {
  const e = new Error(code); e.code = code; throw e;
}
const isPlain = (v) => v !== null && typeof v === "object" &&
  !Array.isArray(v);
const isNonEmptyString = (v) =>
  typeof v === "string" && v.length > 0;

/**
 * Validate + freeze the full requested policy. A bare approval
 * string (the old supervisor requested shape) is not a policy:
 * sandbox/network/MCP/hook facts must be present to apply.
 */
export function validateProviderPolicy(policy) {
  if (!isPlain(policy)) fail("provider_policy_unavailable");
  const allowed = ["sandbox", "approval", "networkAccess",
    "mcpServers", "hookTrust"];
  if (Object.keys(policy).some((k) => !allowed.includes(k)) ||
      !SANDBOX_MODES.includes(policy.sandbox) ||
      !APPROVAL_POLICIES.includes(policy.approval) ||
      typeof policy.networkAccess !== "boolean" ||
      !Array.isArray(policy.mcpServers) ||
      policy.mcpServers.some((n) => !MCP_NAME.test(n ?? "")) ||
      new Set(policy.mcpServers).size !== policy.mcpServers.length ||
      (policy.hookTrust !== undefined &&
        !HOOK_TRUST.includes(policy.hookTrust))) {
    fail("provider_policy_invalid");
  }
  // Contradictions the app-server cannot honour: read-only has
  // no network, danger-full-access cannot withhold it.
  if ((policy.sandbox === "readOnly" && policy.networkAccess) ||
      (policy.sandbox === "dangerFullAccess" &&
        !policy.networkAccess)) {
    fail("provider_policy_invalid");
  }
  return Object.freeze({
    sandbox: policy.sandbox,
    approval: policy.approval,
    networkAccess: policy.networkAccess,
    mcpServers: Object.freeze([...policy.mcpServers]),
    ...(policy.hookTrust !== undefined
      ? { hookTrust: policy.hookTrust } : {}),
  });
}

/** Provider version pin must match the initialize userAgent. */
export function assertProviderVersionPin(pin, initializeResult) {
  if (!isNonEmptyString(pin)) {
    fail("provider_version_pin_unavailable");
  }
  const userAgent = initializeResult?.userAgent;
  if (!isNonEmptyString(userAgent)) {
    fail("provider_version_unobserved");
  }
  // A pin naming a full userAgent matches exactly. The
  // registration pin form codex-<version>+sha256:<digest>
  // pins the version token (the digest binds the artifact,
  // verified elsewhere); a bare version pin likewise must
  // appear as a delimited token, never as a substring of a
  // different version.
  const exact = /[\s/]/.test(pin);
  const version = pin.match(
    /^codex-(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)(?:\+sha256:[0-9a-f]+)?$/,
  )?.[1] ?? pin;
  const token = new RegExp(
    `(^|[^A-Za-z0-9.+_-])${version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}` +
    `($|[^A-Za-z0-9.+_-])`);
  if (exact ? userAgent !== pin : !token.test(userAgent)) {
    fail("provider_version_pin_mismatch");
  }
  return userAgent;
}

/**
 * thread/start params applying the full policy. MCP overrides
 * are built from the configured-server inventory observed via
 * config/read: every configured server outside the allowlist
 * is disabled, every allowlisted server must already be
 * configured (enabling an unconfigured name would invent a
 * server definition), and hooks are disabled unless the policy
 * trusts them.
 */
export function buildThreadStartParams({
  model, cwd, policy, configuredMcpServers,
}) {
  if (!isNonEmptyString(model) || !isNonEmptyString(cwd)) {
    fail("provider_policy_invalid");
  }
  if (!Array.isArray(configuredMcpServers)) {
    fail("provider_effective_facts_unavailable");
  }
  const config = {};
  if (policy.sandbox === "workspaceWrite") {
    config["sandbox_workspace_write.network_access"] =
      policy.networkAccess;
  }
  for (const name of configuredMcpServers) {
    config[`mcp_servers.${name}.enabled`] =
      policy.mcpServers.includes(name);
  }
  for (const name of policy.mcpServers) {
    if (!configuredMcpServers.includes(name)) {
      fail("provider_mcp_server_unconfigured");
    }
  }
  config["features.hooks"] =
    policy.hookTrust === "trusted" || policy.hookTrust === "managed";
  const sandbox = SANDBOX_WIRE_MODES[policy.sandbox];
  if (sandbox === undefined) fail("provider_policy_invalid");
  return Object.freeze({
    model,
    cwd,
    approvalPolicy: policy.approval,
    sandbox,
    config: Object.freeze(config),
  });
}

/** Configured MCP server names from a config/read result. */
export function configuredMcpServersFromConfigRead(result) {
  const config = result?.config;
  if (!isPlain(config)) {
    fail("provider_effective_facts_unavailable");
  }
  const servers = config.mcp_servers ?? config.mcpServers;
  if (servers === undefined || servers === null) return [];
  if (!isPlain(servers)) {
    fail("provider_effective_facts_unavailable");
  }
  return Object.keys(servers);
}

function sandboxFacts(sandbox) {
  // Effective sandbox: SandboxPolicy object {type,
  // networkAccess?, ...} with a camelCase type tag in current
  // app-server, mode string in older transcripts. Either casing
  // is accepted, but only exact known values, normalised to the
  // internal mode; anything else (unknown tag such as
  // externalSandbox, wrong case, non-boolean networkAccess) is
  // not a usable fact and fails closed upstream.
  const normalise = (value) => SANDBOX_MODES.includes(value)
    ? value : SANDBOX_FROM_WIRE[value] ?? null;
  if (typeof sandbox === "string") {
    const type = normalise(sandbox);
    return type === null
      ? null : { type, networkAccess: undefined };
  }
  if (isPlain(sandbox) && isNonEmptyString(sandbox.type)) {
    const type = normalise(sandbox.type);
    if (type === null ||
        (sandbox.networkAccess !== undefined &&
          typeof sandbox.networkAccess !== "boolean")) {
      return null;
    }
    return { type, networkAccess: sandbox.networkAccess };
  }
  return null;
}

/**
 * Validate thread/start effective facts against the request.
 * Returns the observed {model, workspaceCwd, sandbox, approval,
 * networkAccess} or throws provider_effective_facts_unavailable
 * / provider_policy_mismatch. No requested value is substituted
 * for a missing observed one.
 */
export function validateThreadStartFacts(result, { model, cwd, policy }) {
  const thread = result?.thread;
  const facts = sandboxFacts(result?.sandbox);
  if (!isPlain(thread) || !isNonEmptyString(thread.id) ||
      !isNonEmptyString(result?.model) ||
      !isNonEmptyString(result?.cwd) ||
      !isNonEmptyString(result?.approvalPolicy) || !facts) {
    fail("provider_effective_facts_unavailable");
  }
  if (result.model !== model || result.cwd !== cwd ||
      result.approvalPolicy !== policy.approval ||
      facts.type !== policy.sandbox) {
    fail("provider_policy_mismatch");
  }
  let networkAccess;
  if (policy.sandbox === "workspaceWrite") {
    if (typeof facts.networkAccess !== "boolean") {
      fail("provider_effective_facts_unavailable");
    }
    networkAccess = facts.networkAccess;
  } else {
    networkAccess = policy.sandbox === "dangerFullAccess";
    if (facts.networkAccess !== undefined &&
        facts.networkAccess !== networkAccess) {
      fail("provider_policy_mismatch");
    }
  }
  if (networkAccess !== policy.networkAccess) {
    fail("provider_policy_mismatch");
  }
  return Object.freeze({
    threadId: thread.id, model: result.model,
    workspaceCwd: result.cwd, approval: result.approvalPolicy,
    sandbox: facts.type, networkAccess,
  });
}

/** Enabled MCP set from mcpServerStatus/list pages. */
export function validateMcpStatus(pages, policy) {
  const enabled = [];
  for (const page of pages) {
    if (!Array.isArray(page?.data)) {
      fail("provider_effective_facts_unavailable");
    }
    for (const entry of page.data) {
      if (!isPlain(entry) || !isNonEmptyString(entry.name) ||
          !isNonEmptyString(entry.runtimeStatus)) {
        fail("provider_effective_facts_unavailable");
      }
      if (entry.runtimeStatus !== "disabled") {
        enabled.push(entry.name);
      }
    }
  }
  const sorted = (a) => [...a].sort();
  if (JSON.stringify(sorted(enabled)) !==
      JSON.stringify(sorted(policy.mcpServers))) {
    fail("provider_policy_mismatch");
  }
  return Object.freeze(sorted(enabled));
}

/**
 * Hook trust from hooks/list. Untrusted/absent policy disables
 * hooks via config override, proven by config/read; trusted
 * requires every enabled hook trusted/managed; managed
 * requires every enabled hook managed.
 */
export function validateHookFacts({ hooksResult, configResult, policy }) {
  const hooksEnabled = policy.hookTrust === "trusted" ||
    policy.hookTrust === "managed";
  const features = configResult?.config?.features;
  if (!isPlain(features) || typeof features.hooks !== "boolean") {
    fail("provider_effective_facts_unavailable");
  }
  if (features.hooks !== hooksEnabled) {
    fail("provider_policy_mismatch");
  }
  if (!hooksEnabled) return policy.hookTrust ?? null;
  if (!Array.isArray(hooksResult?.data)) {
    fail("provider_effective_facts_unavailable");
  }
  for (const record of hooksResult.data) {
    if (!isPlain(record) || !Array.isArray(record.hooks) ||
        (Array.isArray(record.errors) && record.errors.length > 0)) {
      fail("provider_effective_facts_unavailable");
    }
    for (const hook of record.hooks) {
      if (!isPlain(hook) || !isNonEmptyString(hook.trustStatus)) {
        fail("provider_effective_facts_unavailable");
      }
      if (hook.enabled === false) continue;
      const trusted = hook.trustStatus === "trusted" ||
        hook.trustStatus === "managed";
      if (!trusted ||
          (policy.hookTrust === "managed" &&
            hook.isManaged !== true)) {
        fail("provider_policy_mismatch");
      }
    }
  }
  return policy.hookTrust;
}
