// PR #131 findings 7 + 11: direct upstream reuse is actually
// linked (Cargo git dependency, allowlisted symbols only, no
// forbidden module paths in helper source) and helper
// qualification is an observed describe handshake — digest
// first, never execute unpinned bytes, bounded spawn, strict
// capability comparison before any server write. Simulated
// data only; the one real spawn is a local sleep script proving
// the describe timeout bound.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { validateRelayConfig } from "../../src/relay/config.mjs";
import { buildProductionDependencies } from "../../src/launcher/builder.mjs";
import { runPreflight } from "../../src/launcher/preflight.mjs";
import {
  expectedHelperDescribe, observeHelperDescribe,
  validateHelperDescribe,
} from "../../src/launcher/helper-describe.mjs";
import {
  SEAM_ALLOWLIST, SEAM_DENYLIST, UPSTREAM_PIN,
} from "../../src/codex-b/contract.mjs";
import {
  ENV, FakeClock, FakeNativeTransport, MockRelay, fakeFetch,
  setupLauncher, sha256DigestOf, simulatedDurabilityOverrides,
} from "./fixtures.mjs";

function harness(t, { mutate, extraOverrides = {} } = {}) {
  const setup = setupLauncher(t, { mutate });
  const clock = new FakeClock();
  const relay = new MockRelay({ clock });
  const { fetchImpl, calls } = fakeFetch({ relay, clock });
  const transports = [];
  const overrides = {
    ...simulatedDurabilityOverrides(setup.durability),
    nativeTransportFactory: (opts) => {
      const transport = new FakeNativeTransport(opts);
      transports.push(transport);
      return transport;
    },
    ...extraOverrides,
  };
  const cfg = validateRelayConfig(
    JSON.parse(fs.readFileSync(setup.configPath, "utf8")), ENV);
  const build = () => buildProductionDependencies({
    cfg, configPath: setup.configPath, capability: "run",
    env: ENV, overrides, now: clock.now,
  });
  const preflight = () => runPreflight({
    cfg, configPath: setup.configPath, env: ENV, fetchImpl,
    approveOutstandingCheckWrite: true, now: clock.now, overrides,
  });
  return { ...setup, clock, relay, calls, cfg, overrides, build,
    preflight, transports };
}

const describeWith = (patch) => () => ({
  ...expectedHelperDescribe("win32"), ...patch,
});

test("F11 describe wrong revision/ops/platform blocks qualification", (t) => {
  for (const [patch, code] of [
    [{ revision: "0".repeat(40) }, "helper_capability_mismatch"],
    [{ repository: "other/repo" }, "helper_capability_mismatch"],
    [{ ops: ["describe"] }, "helper_capability_mismatch"],
    [{ platform: "linux" }, "helper_capability_mismatch"],
    [{ nativeLinked: false }, "helper_capability_mismatch"],
    [{ relaycastClientInstantiated: true },
      "helper_capability_mismatch"],
    [{ relaycastBuildDependency: false },
      "helper_capability_mismatch"],
    [{ hide: "Always" }, "helper_capability_mismatch"],
    [{ loadedOnly: false }, "helper_capability_mismatch"],
    [{ protocol: "kanso-native-helper/2" },
      "helper_capability_mismatch"],
    [{ abiVersion: 2 }, "helper_abi_unsupported"],
    [{ surprise: true }, "helper_capability_mismatch"],
  ]) {
    const h = harness(t, {
      extraOverrides: { describeHelper: describeWith(patch) },
    });
    const built = h.build();
    assert.ok(built.blockers.includes(code),
      `${JSON.stringify(patch)} -> ${built.blockers}`);
    // Config qualified:true + abiVersion:1 alone qualify nothing.
    assert.equal(h.transports[0].opts.qualified, false);
    assert.equal(h.transports[0].opts.observedDescribe, null);
    assert.equal(built.helperSummary.describeObserved, false);
  }
});

test("F11 config abiVersion alone qualifies nothing", (t) => {
  // Config declares abi 2, helper observes abi 1: unsupported,
  // and the describe still ran (digest matched first).
  let describeCalls = 0;
  const h = harness(t, {
    mutate: (raw) => {
      raw.composition.launcher.helper.abiVersion = 2;
    },
    extraOverrides: {
      describeHelper: () => {
        describeCalls += 1;
        return expectedHelperDescribe("win32");
      },
    },
  });
  const built = h.build();
  assert.ok(built.blockers.includes("helper_abi_unsupported"));
  assert.equal(describeCalls, 1);
  assert.equal(h.transports[0].opts.qualified, false);
});

test("F11 no describe spawn before digest match", (t) => {
  let describeCalls = 0;
  const counting = {
    describeHelper: () => {
      describeCalls += 1;
      return expectedHelperDescribe("win32");
    },
  };
  const drift = harness(t, {
    mutate: (raw) => {
      raw.composition.launcher.helper.sha256 =
        `sha256:${"0".repeat(64)}`;
    },
    extraOverrides: counting,
  });
  assert.ok(drift.build().blockers.includes("helper_hash_mismatch"));
  assert.equal(describeCalls, 0);
  const missing = harness(t, {
    mutate: (raw, { root }) => {
      raw.composition.launcher.helper.path =
        path.join(root, "no-such-helper.exe");
    },
    extraOverrides: counting,
  });
  assert.ok(missing.build().blockers.includes("helper_missing"));
  assert.equal(describeCalls, 0);
});

test("F11 describe hang is bounded and unavailable", (t) => {
  const h = harness(t, {
    mutate: (raw, { helperPath }) => {
      // Real local script as the pinned helper bytes: it hangs,
      // so only the bounded spawn can save the builder.
      const script = "#!/bin/sh\nsleep 30\n";
      fs.writeFileSync(helperPath, script);
      fs.chmodSync(helperPath, 0o755);
      raw.composition.launcher.helper.sha256 =
        sha256DigestOf(script);
    },
    extraOverrides: {
      describeHelper: undefined,
      helperDescribeTimeoutMs: 150,
    },
  });
  // extraOverrides describeHelper:undefined must not shadow the
  // simulated one into a real spawn — delete it explicitly.
  delete h.overrides.describeHelper;
  const started = Date.now();
  const built = h.build();
  assert.ok(Date.now() - started < 10_000, "describe spawn bounded");
  assert.ok(built.blockers.includes("helper_describe_unavailable"),
    built.blockers.join(","));
  assert.equal(h.transports[0].opts.qualified, false);
});

test("F11 describe blocker precedes any server write", async (t) => {
  const h = harness(t, {
    extraOverrides: {
      describeHelper: describeWith({ revision: "0".repeat(40) }),
    },
  });
  const { exitCode, evidence } = await h.preflight();
  assert.equal(exitCode, 2);
  assert.ok(evidence.blockers.includes("helper_capability_mismatch"));
  assert.equal(evidence.outstanding.called, false);
  assert.equal(h.relay.count("POST", "/node/outstanding-check"), 0);
  assert.equal(evidence.helper.describeObserved, false);
  assert.equal(evidence.helper.nativeLinked, null);
});

test("F11 matching describe qualifies and is cached/evidence-bound",
  async (t) => {
    const h = harness(t);
    const built = h.build();
    assert.deepEqual(built.blockers, []);
    assert.equal(h.transports[0].opts.qualified, true);
    assert.equal(
      h.transports[0].opts.observedDescribe.revision,
      UPSTREAM_PIN.revision);
    assert.equal(h.transports[0].describe().nativeLinked, true);
    assert.equal(built.helperSummary.describeObserved, true);
    assert.equal(built.helperSummary.protocol,
      "kanso-native-helper/1");
    assert.equal(built.helperSummary.relaycastBuildDependency, true);
    assert.equal(
      built.helperSummary.relaycastClientInstantiated, false);
    const { exitCode, evidence } = await h.preflight();
    assert.equal(exitCode, 0);
    assert.equal(evidence.helper.describeObserved, true);
  });

test("F11 validate/observe units: strict shape, scrubbed env", () => {
  const good = expectedHelperDescribe("linux");
  assert.equal(validateHelperDescribe(good, {
    platform: "linux", configAbiVersion: 1,
  }), null);
  assert.equal(validateHelperDescribe(good, {
    platform: "win32", configAbiVersion: 1,
  }), "helper_capability_mismatch");
  let seenEnv = null;
  const observed = observeHelperDescribe({
    helperPath: "/pinned/helper", codexHome: "/home/.codex-2",
    platform: "linux", configAbiVersion: 1,
    env: {
      PATH: "/bin", OPENAI_API_KEY: "x", RANDOM_SECRET: "y",
      CODEX_HOME: "/wrong",
    },
    runDescribe: ({ env }) => { seenEnv = env; return good; },
  });
  assert.equal(observed.blocker, null);
  assert.equal(seenEnv.CODEX_HOME, "/home/.codex-2");
  assert.equal(seenEnv.CODEX_SQLITE_HOME, "/home/.codex-2");
  assert.equal(Object.hasOwn(seenEnv, "OPENAI_API_KEY"), false);
  assert.equal(Object.hasOwn(seenEnv, "RANDOM_SECRET"), false);
  const refused = observeHelperDescribe({
    helperPath: "/pinned/helper", codexHome: "/h",
    platform: "linux", configAbiVersion: 1,
    runDescribe: () => { throw new Error("boom"); },
  });
  assert.deepEqual(refused,
    { describe: null, blocker: "helper_describe_unavailable" });
});

test("F7 contract allowlist names only direct-reuse symbols", () => {
  for (const entry of SEAM_ALLOWLIST) {
    assert.ok(entry.startsWith("agent_relay_node::relay::"), entry);
  }
  const joined = SEAM_ALLOWLIST.join(" ");
  for (const symbol of [
    "SystemRunner::proxy_in_account", "send_if_loaded",
    "try_loaded_threads", "Hide::Never", "TurnError",
    "frame", "upgrade_request", "Decoder", "RolloutSummary::load",
    "RolloutSummary::turn_for", "process_sessions",
    "thread_is_live", "running_app_server_in",
    "app_server_login_problem", "ProcessTable",
    "SystemProcesses", "peer::current_uid",
  ]) {
    assert.ok(joined.includes(symbol), symbol);
  }
  assert.ok(SEAM_DENYLIST.includes("send_to_spawned"));
  assert.ok(SEAM_DENYLIST.includes("send_spawned"));
  assert.equal(UPSTREAM_PIN.crate, "agent-relay-node");
});

test("F7 Cargo links pinned crate; helper source names no denied path",
  () => {
    const nativeDir = new URL(
      "../../native/kanso-native-helper/", import.meta.url);
    const cargo = fs.readFileSync(
      new URL("Cargo.toml", nativeDir), "utf8");
    assert.match(cargo, /agent-relay-node\s*=\s*\{[^}]*git\s*=/);
    assert.ok(cargo.includes(`rev = "${UPSTREAM_PIN.revision}"`));
    assert.match(cargo, /default-features\s*=\s*false/);
    assert.match(cargo, /\[workspace\]/);
    // Cargo.lock is committed and pins the exact upstream rev:
    // the git source in the lock must match UPSTREAM_PIN, so a
    // stale or drifted lock fails here instead of qualifying.
    const lock = fs.readFileSync(
      new URL("Cargo.lock", nativeDir), "utf8");
    assert.match(lock, /name = "agent-relay-node"/);
    assert.ok(lock.includes(
      "git+https://github.com/AgentWorkforce/relay" +
      `?rev=${UPSTREAM_PIN.revision}#${UPSTREAM_PIN.revision}`),
      "Cargo.lock does not pin the upstream revision");
    // Reimplementation modules are gone, upstream facade exists.
    for (const gone of ["app_server.rs", "ws.rs", "proxy_io.rs"]) {
      assert.equal(fs.existsSync(
        new URL(`src/${gone}`, nativeDir)), false, gone);
    }
    assert.ok(fs.existsSync(new URL("src/upstream.rs", nativeDir)));
    // Forbidden module paths in helper source. `server::` is
    // matched with a non-identifier boundary so the allowlisted
    // app_server module does not false-positive.
    const forbidden = [
      /relaycast::/, /daemon::/, /(^|[^_a-zA-Z])server::/,
      /fleet::/, /spawn::/, /send_to_spawned/, /send_spawned/,
      /queue::/, /router::/,
    ];
    const srcDir = new URL("src/", nativeDir);
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true })
      .flatMap((e) => e.isDirectory()
        ? walk(new URL(`${e.name}/`, dir))
        : [new URL(e.name, dir)]);
    for (const file of walk(srcDir)) {
      if (!file.pathname.endsWith(".rs")) continue;
      const text = fs.readFileSync(file, "utf8");
      for (const pattern of forbidden) {
        assert.ok(!pattern.test(text),
          `${file.pathname} matches ${pattern}`);
      }
      // Upstream symbols are named in exactly one module.
      if (!file.pathname.endsWith("upstream.rs")) {
        assert.ok(!text.includes("agent_relay_node::"),
          `${file.pathname} names upstream symbols`);
      }
    }
  });
