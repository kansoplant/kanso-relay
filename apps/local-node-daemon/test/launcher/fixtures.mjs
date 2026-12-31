// Launcher test fixtures: simulated config/helper/registration on
// a temp disk, a fake native transport factory, and a fake Pool
// observe wire response. No live endpoint, token or binding.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
  IDS, LOCAL_CONFIG, expectedBindingFixture, registrationFixture,
} from "../composition/harness.mjs";
import { FakeClock, MockRelay } from "../composition/mock-relay.mjs";

export { IDS, LOCAL_CONFIG, FakeClock, MockRelay };

const require = createRequire(import.meta.url);
export const { Journal } = require(
  "../../../../packages/local-daemon/dist/journal.js");

export const ENV = Object.freeze({
  KANSO_RELAY_AGENT_TOKEN: "agent-token",
  KANSO_RELAY_NODE_TOKEN: "kn_node-token",
  KANSO_POOL_TOKEN: "pool-token-fixture",
});

export const sha256DigestOf = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;

/** Fake native transport: observed facts are scriptable per test. */
export class FakeNativeTransport {
  constructor(opts, script = {}) {
    this.opts = opts;
    this.script = script;
    this.available = script.available ?? true;
    this.calls = [];
  }
  describe() {
    return {
      repository: "AgentWorkforce/relay",
      revision: "6c500d5f3b5f1407c476ad84a647087d1840c73a",
      features: "default-features=false",
      nativeLinked: false,
    };
  }
  async loadedThreads() {
    this.calls.push("loadedThreads");
    return { homeIdentity: "vol1:file42", threadIds: this.script.threadIds ?? ["thread-1"] };
  }
  async readThread() {
    this.calls.push("readThread");
    return {
      threadId: "thread-1",
      homeIdentity: "vol1:file42",
      workspaceCwd: this.script.workspaceCwd ?? LOCAL_CONFIG.workspaceCwd,
      model: this.script.model ?? LOCAL_CONFIG.model,
      policy: this.script.policy ?? { ...LOCAL_CONFIG.policy },
    };
  }
  async verifyProcess() {
    this.calls.push("verifyProcess");
    return {
      ok: true, homeIdentity: "vol1:file42", pid: 4242,
      startTime: "2027-01-01T00:00:00Z", executable: "codex.exe",
      identity: null,
      envProvenance: this.script.envProvenance ?? "verified",
      envObserved: null,
    };
  }
  async rolloutState() { throw new Error("not used in preflight"); }
  async sendIfLoaded() { throw new Error("preflight must never send"); }
  async observeReceipt() { throw new Error("not used in preflight"); }
}

export function poolObservation(overrides = {}, clock = null) {
  const now = clock?.now() ?? Date.now();
  return {
    schemaVersion: 1,
    observedAtMs: now,
    registrationId: IDS.registrationId,
    recipientId: IDS.recipientId,
    registrationGeneration: 3,
    homeIdentity: "vol1:file42",
    homeRef: "codex-home-a",
    lease: {
      poolLeaseRef: "pool-lease-1", fencingEpoch: 11,
      expiresAtMs: now + 3_600_000, ownership: "external_owned",
      leaseScope: "inject_only", state: "active",
    },
    quota: { remainingPercent: 80, observedAtMs: now, stale: false },
    ...overrides,
  };
}

/**
 * Temp-root setup: helper file with pinned hash, registration
 * cache, provisioned journal (test-only provisioning), config
 * file with a launcher object. `mutate` edits the raw config
 * object before it is written.
 */
export function setupLauncher(t, { mutate = null, registration = {}, provisionJournal = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanso-launcher-"));
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(root, "state"), { mode: 0o700 });
  const helperPath = path.join(root, "kanso-native-helper.exe");
  fs.writeFileSync(helperPath, "simulated helper bytes v1");
  const helperSha256 = sha256DigestOf(fs.readFileSync(helperPath));
  fs.writeFileSync(path.join(root, "registration.json"),
    JSON.stringify(registrationFixture(registration)));
  if (provisionJournal) {
    const journal = Journal.open({
      dir: path.join(root, "state", "journal"),
      registrationId: IDS.registrationId,
      continuityAnchorPath: path.join(root, "state", "journal.anchor.json"),
      provisionNewJournal: true,
    });
    journal.close();
  }
  const rawConfig = {
    version: 1, enabled: true, mode: "single_route",
    baseUrl: "https://relay.example",
    recipientAgentId: IDS.recipientId,
    registrationId: IDS.registrationId,
    composition: {
      version: 1,
      journalDir: "state/journal",
      continuityAnchorPath: "state/journal.anchor.json",
      stateStorePath: "state/composition-state.json",
      registrationPath: "registration.json",
      nodeId: IDS.nodeId,
      providerSessionRef: "provider-session-1",
      expectedSessionGeneration: 7,
      provisionNewJournal: false,
      localConfig: LOCAL_CONFIG,
      expectedBinding: expectedBindingFixture(),
      pool: { kind: "external" },
      native: { kind: "helper" },
      launcher: {
        schemaVersion: 1,
        binding: { status: "approved" },
        helper: {
          path: helperPath,
          sha256: helperSha256,
          abiVersion: 1,
          qualified: true,
          codexHome: path.join(root, "home", ".codex-2"),
          rolloutPath: path.join(root, "home", "rollout.jsonl"),
          pid: 4242,
          expectedProcess: {
            startTime: "2027-01-01T00:00:00Z", executable: "codex.exe",
          },
        },
        pool: {
          endpoint: "http://127.0.0.1:4273",
          credentialRef: { kind: "env", name: "KANSO_POOL_TOKEN" },
          timeoutMs: 5000,
          maxObservationAgeMs: 30000,
        },
        credentials: {
          agentTokenRef: { kind: "env", name: "KANSO_RELAY_AGENT_TOKEN" },
          nodeTokenRef: { kind: "env", name: "KANSO_RELAY_NODE_TOKEN" },
        },
        durability: { required: false },
      },
    },
  };
  mutate?.(rawConfig, { root, helperPath, helperSha256 });
  const configPath = path.join(root, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(rawConfig));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, configPath, rawConfig, helperPath, helperSha256 };
}

/**
 * Combined fake fetch: Pool observe endpoint + MockRelay for the
 * Relay endpoints. Records every call so tests can prove no
 * claim/submit/ACK/fence-acquire/Pool-mutation ever happened.
 */
export function fakeFetch({ relay, poolBody = null, poolStatus = 200, clock = null }) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const parsed = new URL(url);
    calls.push(`${options.method ?? "GET"} ${parsed.pathname}`);
    if (parsed.pathname === "/pool/observe") {
      const body = poolBody ?? poolObservation({}, clock);
      return {
        ok: poolStatus >= 200 && poolStatus < 300,
        status: poolStatus,
        json: async () => body,
      };
    }
    return relay.fetch(url, options);
  };
  return { fetchImpl, calls };
}
