// Launcher test fixtures: simulated config/helper/registration on
// a temp disk, a fake native transport, a fake Pool observe wire
// response, and a SIMULATED Windows durability binding + handle
// inspector so the whole launcher suite is Windows-portable: no
// bare Journal.open (which needs the native binding on win32 and
// fails native_unavailable there), no POSIX-only assumptions.
// The journal is provisioned by hand from the package's own
// record/anchor primitives under the simulated inspector. No
// live endpoint, token or binding; simulated facts prove wiring
// and policy logic only, never Windows durability.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import {
  IDS, LOCAL_CONFIG, expectedBindingFixture, registrationFixture,
} from "../composition/harness.mjs";
import { FakeClock, MockRelay } from "../composition/mock-relay.mjs";
import {
  expectedHelperDescribe,
} from "../../src/launcher/helper-describe.mjs";

export { IDS, LOCAL_CONFIG, FakeClock, MockRelay };

const require = createRequire(import.meta.url);
const dist = (name) =>
  require(`../../../../packages/local-daemon/dist/${name}.js`);
export const { Journal } = dist("journal");
const { sealRecord, encodeFrame, GENESIS_HASH } = dist("journal-record");
const { writeContinuityAnchor } = dist("continuity-anchor");

export const ENV = Object.freeze({
  KANSO_RELAY_AGENT_TOKEN: "agent-token",
  KANSO_RELAY_NODE_TOKEN: "kn_node-token",
  KANSO_POOL_TOKEN: "pool-token-fixture",
});

export const SIM_OWNER_SID = "S-1-5-21-1000-1000-1000-1001";
export const SIM_ACL_POLICY = Object.freeze({
  ownerSid: SIM_OWNER_SID, allowSystem: false,
});

export const sha256DigestOf = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;

/**
 * Simulated Windows handle inspector: real lstat facts dressed
 * with a protected owner-only DACL, so guardPath's Windows ACL
 * policy runs identically on Linux and Windows. `script` can
 * poison facts per path substring (reparse, broad ACL, ADS...).
 */
export function simulatedWindowsInspector(script = null) {
  return {
    inspect(targetPath) {
      let st;
      try {
        st = fs.lstatSync(targetPath);
      } catch {
        return {
          exists: false, kind: "missing", isReparse: false,
          reparseTag: 0, hardLinkCount: 0, identity: "", acl: null,
          mode: null, alternateDataStreams: [], finalPath: null,
        };
      }
      const facts = {
        exists: true,
        kind: st.isFile() ? "file" : st.isDirectory() ? "directory" : "other",
        isReparse: st.isSymbolicLink(),
        reparseTag: 0,
        hardLinkCount: st.nlink,
        identity: `${st.dev}:${st.ino}`,
        acl: {
          protectedDacl: true,
          ownerSid: SIM_OWNER_SID,
          aces: [{ sid: SIM_OWNER_SID, type: "allow", rights: "full" }],
        },
        mode: null,
        alternateDataStreams: [],
        finalPath: fs.realpathSync(targetPath),
      };
      return script ? script(targetPath, facts) : facts;
    },
  };
}

/**
 * Simulated Windows durability binding over the real filesystem:
 * same DurabilityBinding surface the builder/preflight consume
 * (inspectPath, lock, append, anchor publication, protected
 * creation), with the simulated inspector above. Records calls
 * so tests can prove preflight takes no lock/write port.
 */
export class SimulatedWindowsDurability {
  constructor({ inspector = simulatedWindowsInspector() } = {}) {
    this.platform = "windows";
    this.inspector = inspector;
    this.calls = [];
  }
  capabilities() {
    return {
      platform: "windows", nativeAvailable: true,
      handleBasedInspector: true, osReleasedSingleWriterLock: true,
      appendFlush: true, anchorPublication: true,
      atomicProtectedCreation: true, processKillRecovery: true,
      powerLossDurability: "not_claimed",
      namespacePersistence: "unqualified",
      guaranteeScope: "simulated fixture only",
    };
  }
  inspectPath(targetPath, expected) {
    this.calls.push(`inspectPath:${expected}`);
    const facts = this.inspector.inspect(targetPath);
    const fail = (code) => {
      const e = new Error(code); e.code = code; throw e;
    };
    if (!facts.exists) fail("path_missing");
    if (facts.isReparse) fail("reparse_point");
    if (facts.kind !== expected) fail("path_kind_mismatch");
    if (expected === "file" && facts.hardLinkCount !== 1) {
      fail("hardlink_count");
    }
    if (facts.alternateDataStreams.length > 0) {
      fail("alternate_data_stream");
    }
    if (!facts.acl?.protectedDacl ||
        facts.acl.ownerSid !== SIM_OWNER_SID) fail("acl_not_protected");
    return facts;
  }
  acquireSingleWriterLock(lockPath) {
    this.calls.push("acquireSingleWriterLock");
    const fd = fs.openSync(lockPath, "wx", 0o600);
    return {
      mechanism: "lockfileex",
      release: () => { fs.closeSync(fd); fs.unlinkSync(lockPath); },
    };
  }
  openAppend(segmentPath) {
    this.calls.push("openAppend");
    this.inspectPath(segmentPath, "file");
    const fd = fs.openSync(segmentPath, "a");
    return {
      appendAndFlush: (bytes) => { fs.writeSync(fd, bytes); fs.fsyncSync(fd); },
      close: () => fs.closeSync(fd),
    };
  }
  publishAnchor(anchorPath, bytes, expectedParentIdentity) {
    this.calls.push("publishAnchor");
    const parent = path.dirname(anchorPath);
    if (this.inspectPath(parent, "directory").identity !==
        expectedParentIdentity) {
      const e = new Error("anchor parent identity changed");
      e.code = "journal_continuity_anchor_invalid";
      throw e;
    }
    const tmp = path.join(
      parent, `.continuity-anchor-${randomBytes(8).toString("hex")}.tmp`);
    fs.writeFileSync(tmp, bytes, { mode: 0o600 });
    fs.renameSync(tmp, anchorPath);
    return { state: "published_verified", namespacePersistenceClaimed: false };
  }
  provisionProtectedPath(targetPath, kind) {
    this.calls.push(`provisionProtectedPath:${kind}`);
    if (kind === "directory") fs.mkdirSync(targetPath, { mode: 0o700 });
    else fs.writeFileSync(targetPath, "", { flag: "wx", mode: 0o600 });
    return this.inspectPath(targetPath, kind);
  }
}

/**
 * Builder overrides: simulated Windows durability plus a
 * SIMULATED helper describe observation (the fixture helper
 * file is text bytes, never executed). Tests exercising the
 * real describe spawn/hang override `describeHelper` themselves.
 */
export function simulatedDurabilityOverrides(durability) {
  return {
    platform: "win32",
    durabilityBindingFactory: () => ({
      binding: durability, inspector: durability.inspector,
    }),
    describeHelper: () => expectedHelperDescribe("win32"),
  };
}

/** Fake native transport: observed facts are scriptable per test. */
export class FakeNativeTransport {
  constructor(opts, script = {}) {
    this.opts = opts;
    this.script = script;
    this.available = script.available ?? true;
    this.calls = [];
  }
  describe() {
    // Simulated observed describe (fixture only, not a helper).
    return this.opts.observedDescribe ??
      expectedHelperDescribe("win32");
  }
  async loadedThreads() {
    this.calls.push("loadedThreads");
    if (this.script.loadedError) throw this.script.loadedError;
    return {
      homeIdentity: this.script.loadedHomeIdentity ?? "vol1:file42",
      threadIds: this.script.threadIds ?? ["thread-1"],
    };
  }
  async readThread() {
    this.calls.push("readThread");
    return {
      threadId: this.script.threadId ?? "thread-1",
      homeIdentity: this.script.threadHomeIdentity ?? "vol1:file42",
      workspaceCwd: this.script.workspaceCwd ?? LOCAL_CONFIG.workspaceCwd,
      model: this.script.model ?? LOCAL_CONFIG.model,
      policy: this.script.policy ?? { ...LOCAL_CONFIG.policy },
    };
  }
  async verifyProcess() {
    this.calls.push("verifyProcess");
    const envProvenance = this.script.envProvenance ?? "verified";
    return {
      ok: this.script.processOk ?? true,
      homeIdentity: this.script.processHomeIdentity ?? "vol1:file42",
      pid: this.script.pid ?? this.opts.pid,
      startTime: this.script.startTime ??
        this.opts.expectedProcess.startTime,
      executable: this.script.executable ??
        this.opts.expectedProcess.executable,
      identity: null,
      envProvenance,
      // A verified claim carries the exact observed env map for
      // the configured home; script can null/poison it to prove
      // preflight refuses a bare "verified" string.
      envObserved: "envObserved" in this.script
        ? this.script.envObserved
        : envProvenance === "verified"
          ? {
              CODEX_HOME: this.opts.codexHome,
              CODEX_SQLITE_HOME: this.opts.codexHome,
            }
          : null,
    };
  }
  async rolloutState() {
    this.calls.push("rolloutState");
    if (this.script.rolloutError) throw this.script.rolloutError;
    return {
      readable: true,
      eventComplete: true,
      idle: true,
      hiddenWaiting: false,
      approvalPending: false,
      rolloutId: "rollout:thread-1",
      threadId: "thread-1",
      homeIdentity: "vol1:file42",
      offset: 100,
      sequence: 7,
      tailHash: sha256DigestOf("rollout-tail"),
      ...(this.script.rollout ?? {}),
    };
  }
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
    sessionGeneration: 7,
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
 * Provision a genesis journal + anchor by hand under the
 * simulated Windows inspector (portable; no writer lock, no
 * native binding). Returns the journalId.
 */
export function provisionSimulatedJournal({ root, durability }) {
  const journalDir = path.join(root, "state", "journal");
  const anchorPath = path.join(root, "state", "journal.anchor.json");
  fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
  const journalId = randomBytes(16).toString("hex");
  const record = sealRecord({
    v: 1, seq: 1, tsMs: 0, registrationId: IDS.registrationId,
    commandId: null, transition: "journal_initialized", binding: null,
    detail: { journalId }, prevHash: GENESIS_HASH,
  });
  fs.writeFileSync(
    path.join(journalDir, "journal-000001.seg"),
    encodeFrame(record), { mode: 0o600 });
  const guard = { platform: "windows", aclPolicy: SIM_ACL_POLICY };
  const parentIdentity = durability.inspector
    .inspect(path.dirname(anchorPath)).identity;
  writeContinuityAnchor(anchorPath, {
    v: 1, journalId, registrationId: IDS.registrationId,
    lastSeq: record.seq, lastHash: record.hash,
  }, durability.inspector, guard, parentIdentity, durability);
  return journalId;
}

/**
 * Temp-root setup: helper file with pinned hash, registration
 * cache, simulated-Windows journal, config file with a launcher
 * object. `mutate` edits the raw config before it is written.
 * The returned durability instance is the one tests inject via
 * simulatedDurabilityOverrides.
 */
export function setupLauncher(t, { mutate = null, registration = {}, provisionJournal = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "kanso-launcher-"));
  fs.chmodSync(root, 0o700);
  fs.mkdirSync(path.join(root, "state"), { mode: 0o700 });
  const helperPath = path.join(root, "kanso-native-helper.exe");
  fs.writeFileSync(helperPath, "simulated helper bytes v1");
  const helperSha256 = sha256DigestOf(fs.readFileSync(helperPath));
  fs.writeFileSync(path.join(root, "registration.json"),
    JSON.stringify(registrationFixture(registration)), { mode: 0o600 });
  const durability = new SimulatedWindowsDurability();
  if (provisionJournal) provisionSimulatedJournal({ root, durability });
  const codexHome = path.join(root, "home", ".codex-2");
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
      localConfig: { ...LOCAL_CONFIG, homeRealPath: codexHome },
      expectedBinding: expectedBindingFixture(),
      pool: { kind: "external" },
      native: { kind: "helper" },
      durability: { aclOwnerSid: SIM_OWNER_SID, aclAllowSystem: false },
      launcher: {
        schemaVersion: 1,
        binding: { status: "approved" },
        helper: {
          path: helperPath,
          sha256: helperSha256,
          abiVersion: 1,
          qualified: true,
          codexHome,
          codexExecutable: path.join(root, "codex.exe"),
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
        durability: { required: true },
      },
    },
  };
  mutate?.(rawConfig, { root, helperPath, helperSha256 });
  const configPath = path.join(root, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(rawConfig));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, configPath, rawConfig, helperPath, helperSha256, durability };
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
      const body = typeof poolBody === "function"
        ? poolBody() : poolBody ?? poolObservation({}, clock);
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
