// HelperNativeTransport tests with an injected fake helper runner
// (explicit testInjection): proves JS<->helper protocol mapping and
// fail-closed gating, never native Windows/Codex behaviour. The
// helper file is real bytes so digest verification is exercised.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  HelperNativeTransport, SEND_SPAWN_GRANT_MAX_MS, sendTimeoutMs,
  spawnGrantValidUntilMs,
} from "../../src/codex-seam/helper-transport.mjs";
import {
  expectedHelperDescribe,
} from "../../src/launcher/helper-describe.mjs";
import { assertNativeTransport } from "../../src/codex-seam/native-transport.mjs";

const digest = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;

function setup({
  qualified = false, responses = {}, helperBytes = "helper-v1",
  observedDescribe = null, now = null,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kanso-helper-"));
  const helperPath = join(dir, "kanso-native-helper");
  writeFileSync(helperPath, helperBytes);
  const rolloutPath = join(dir, "rollout.jsonl");
  const codexHome = join(dir, ".codex-2");
  const calls = [];
  const transport = new HelperNativeTransport({
    helperPath,
    codexHome,
    codexExecutable: join(dir, "codex.exe"),
    workspaceCwd: dir,
    rolloutPath,
    homeIdentity: "home-hash-2",
    pid: 4242,
    expectedProcess: { startTime: "01dc0000", executable: "codex.exe" },
    qualified,
    helperSha256: qualified ? digest(helperBytes) : null,
    observedDescribe,
    ...(now ? { now } : {}),
    testInjection: true,
    run: (request, env) => {
      calls.push({ request, env });
      const response = responses[request.op];
      if (response instanceof Error) throw response;
      return response ?? {};
    },
  });
  return { transport, calls, dir, helperPath, codexHome };
}

const sendArgs = (dir, codexHome) => ({
  threadId: "thread-1",
  homeIdentity: "home-hash-2",
  hide: "Never",
  payload: "hello",
  commandId: "cmd-1",
  correlationId: "corr-1",
  payloadDigest: digest("hello"),
  env: { CODEX_HOME: codexHome, CODEX_SQLITE_HOME: codexHome },
  cwd: dir,
  validUntilMs: Date.now() + 60_000,
});

test("unqualified: every op refuses with zero runner calls", async () => {
  const { transport, calls, dir, codexHome } = setup();
  assert.equal(transport.available, false);
  assert.equal(assertNativeTransport(transport), transport);
  // No builder-observed describe: claims nothing but unavailable.
  assert.deepEqual(transport.describe(),
    { code: "native_unavailable" });
  await assert.rejects(
    transport.loadedThreads({ homeIdentity: "home-hash-2" }),
    /native_unavailable/,
  );
  await assert.rejects(
    transport.sendIfLoaded(sendArgs(dir, codexHome)),
    /native_unavailable/,
  );
  assert.equal(calls.length, 0);
});

test("qualified requires recorded hash; injection must be explicit", () => {
  assert.throws(
    () => new HelperNativeTransport({
      helperPath: "/h", codexHome: "/c", codexExecutable: "/x",
      workspaceCwd: "/w", rolloutPath: "/r", homeIdentity: "home",
      qualified: true,
    }),
    /helperSha256/,
  );
  assert.throws(
    () => new HelperNativeTransport({
      helperPath: "/h", codexHome: "/c", codexExecutable: "/x",
      workspaceCwd: "/w", rolloutPath: "/r", homeIdentity: "home",
      run: () => ({}),
    }),
    /testInjection/,
  );
});

test("wrong/missing/replaced helper binary never runs", async () => {
  const wrong = setup({ qualified: true });
  writeFileSync(wrong.helperPath, "tampered");
  assert.equal(wrong.transport.available, true); // checked at construct
  await assert.rejects(
    wrong.transport.loadedThreads({ homeIdentity: "home-hash-2" }),
    /native_unavailable/,
  );
  assert.equal(wrong.calls.length, 0);
  assert.equal(wrong.transport.available, false);

  const dir = mkdtempSync(join(tmpdir(), "kanso-helper-"));
  const missing = new HelperNativeTransport({
    helperPath: join(dir, "nope"),
    codexHome: dir, codexExecutable: join(dir, "codex.exe"),
    workspaceCwd: dir, rolloutPath: join(dir, "r"),
    homeIdentity: "home-hash-2", qualified: true,
    helperSha256: digest("anything"),
  });
  assert.equal(missing.available, false);
  await assert.rejects(
    missing.loadedThreads({ homeIdentity: "home-hash-2" }),
    /native_unavailable/,
  );
});

test("sendIfLoaded: exact trailer, scrubbed env both homes", async () => {
  const { transport, calls, dir, codexHome } = setup({
    qualified: true,
    responses: { sendIfLoaded: { submitted: true } },
  });
  const sent = await transport.sendIfLoaded(sendArgs(dir, codexHome));
  assert.equal(sent.submitted, true);
  assert.equal(calls[0].request.hide, "Never");
  assert.equal(calls[0].request.messageId, "corr-1");
  assert.ok(calls[0].request.validUntilMs > Date.now());
  assert.ok(calls[0].request.codexExecutable.endsWith("codex.exe"));
  assert.match(
    calls[0].request.text,
    /\[kanso-command:cmd-1 correlation:corr-1 digest:sha256:[0-9a-f]{64} thread:thread-1 home:home-hash-2\]$/,
  );
  assert.equal(calls[0].env.CODEX_HOME, codexHome);
  assert.equal(calls[0].env.CODEX_SQLITE_HOME, codexHome);
  assert.equal(Object.hasOwn(calls[0].env, "OPENAI_API_KEY"), false);
});

test("sendIfLoaded refuses wrong home, dirty env, wrong cwd", async () => {
  const { transport, calls, dir, codexHome } = setup({ qualified: true });
  const base = sendArgs(dir, codexHome);
  await assert.rejects(
    transport.sendIfLoaded({ ...base, homeIdentity: "other" }),
    /thread_home_mismatch/,
  );
  await assert.rejects(
    transport.sendIfLoaded({
      ...base,
      env: { ...base.env, OPENAI_API_KEY: "x" },
    }),
    /existing_process_env_unreadable/,
  );
  await assert.rejects(
    transport.sendIfLoaded({
      ...base,
      env: { CODEX_HOME: codexHome, CODEX_SQLITE_HOME: "/elsewhere" },
    }),
    /existing_process_env_unreadable/,
  );
  await assert.rejects(
    transport.sendIfLoaded({ ...base, cwd: "/elsewhere" }),
    /existing_process_env_unreadable/,
  );
  await assert.rejects(
    transport.sendIfLoaded({ ...base, hide: "Always" }),
    /policy_mismatch/,
  );
  assert.equal(calls.length, 0);
});

test("verifyProcess: observed facts only, env never fabricated", async () => {
  const { transport, codexHome } = setup({
    qualified: true,
    responses: {
      verifyProcess: {
        pid: 4242, startTime: "01dc0000", executable: "codex.exe",
        identity: "4242:01dc0000:codex.exe", envProvenance: "unknown",
      },
    },
  });
  const result = await transport.verifyProcess({
    homeIdentity: "home-hash-2",
  });
  assert.equal(result.startTime, "01dc0000");
  assert.equal(result.executable, "codex.exe");
  // Helper did not observe env: unknown, not configured strings.
  assert.equal(result.envProvenance, "unknown");
  assert.equal(result.envObserved, null);
  assert.notEqual(result.envObserved?.CODEX_HOME, codexHome);
});

test("verifyProcess refuses recycled pid / wrong home", async () => {
  const { transport, calls } = setup({
    qualified: true,
    responses: {
      verifyProcess: {
        pid: 4242, startTime: "99999999", executable: "codex.exe",
      },
    },
  });
  await assert.rejects(
    transport.verifyProcess({ homeIdentity: "home-hash-2" }),
    /process_unverified/,
  );
  await assert.rejects(
    transport.verifyProcess({ homeIdentity: "other" }),
    /thread_home_mismatch/,
  );
  assert.equal(calls.length, 1);
});

test("rolloutState requires known session-bound complete state", async () => {
  const tailHash = digest("tail");
  const good = setup({
    qualified: true,
    responses: {
      rolloutState: {
        known: true, idle: true, hiddenWaiting: false,
        approvalPending: false, tornTail: false,
        lastEvent: "task_complete", sessionId: "thread-1",
        offset: 128, sequence: 3, tailHash, eventComplete: true,
      },
    },
  });
  const state = await good.transport.rolloutState({
    homeIdentity: "home-hash-2", threadId: "thread-1",
  });
  assert.equal(state.idle, true);
  assert.equal(state.offset, 128);
  assert.equal(state.tailHash, tailHash);

  for (const patch of [
    { known: false }, { sessionId: "thread-2" },
    { eventComplete: false }, { tailHash: "bad" },
  ]) {
    const bad = setup({
      qualified: true,
      responses: {
        rolloutState: {
          known: true, idle: true, sessionId: "thread-1",
          offset: 1, sequence: 1, tailHash, eventComplete: true,
          ...patch,
        },
      },
    });
    await assert.rejects(
      bad.transport.rolloutState({
        homeIdentity: "home-hash-2", threadId: "thread-1",
      }),
      /rollout_unreadable/,
    );
  }
});

test("observeReceipt maps observed chain, verifies payload digest", async () => {
  const before = {
    rolloutId: "rollout:thread-1", threadId: "thread-1",
    homeIdentity: "home-hash-2", offset: 100, sequence: 2,
    tailHash: digest("before"),
  };
  const chain = [{
    eventId: digest("event"), sequence: 3, startOffset: 100,
    endOffset: 220, prevHash: before.tailHash,
    eventHash: digest("event-hash"), eventComplete: true,
  }];
  const { transport, calls } = setup({
    qualified: true,
    responses: {
      observeReceipt: {
        sessionId: "thread-1", payloadText: "hello", chain,
        upstreamTurnId: "turn-1",
      },
    },
  });
  const receipt = await transport.observeReceipt({
    threadId: "thread-1", homeIdentity: "home-hash-2",
    commandId: "cmd-1", correlationId: "corr-1",
    payloadDigest: digest("hello"), beforeRollout: before,
  });
  assert.equal(receipt.sequence, 3);
  assert.equal(receipt.offset, 220);
  assert.equal(receipt.chain, chain);
  assert.equal(receipt.upstreamTurnId, "turn-1");
  assert.equal(calls[0].request.afterOffset, 100);
  assert.equal(calls[0].request.beforeTailHash, before.tailHash);

  const wrongPayload = setup({
    qualified: true,
    responses: {
      observeReceipt: {
        sessionId: "thread-1", payloadText: "other", chain,
        upstreamTurnId: "turn-1",
      },
    },
  });
  await assert.rejects(
    wrongPayload.transport.observeReceipt({
      threadId: "thread-1", homeIdentity: "home-hash-2",
      commandId: "cmd-1", correlationId: "corr-1",
      payloadDigest: digest("hello"), beforeRollout: before,
    }),
    /receipt_mismatch/,
  );
  await assert.rejects(
    transport.observeReceipt({
      threadId: "thread-1", homeIdentity: "home-hash-2",
      commandId: "cmd-1", correlationId: "corr-1",
      payloadDigest: digest("hello"), beforeRollout: null,
    }),
    /receipt_unreadable/,
  );
});

test("describe returns cached observed capability only", () => {
  const observed = expectedHelperDescribe("win32");
  const { transport } = setup({ qualified: true, observedDescribe: observed });
  assert.equal(transport.describe().nativeLinked, true);
  assert.equal(transport.describe().relaycastBuildDependency, true);
  assert.equal(transport.describe().relaycastClientInstantiated, false);
  assert.equal(transport.describe().protocol, "kanso-native-helper/1");
  assert.equal(assertNativeTransport(transport), transport);
});

test("send deadline: timeout halves, floor refuses before spawn", async () => {
  assert.equal(sendTimeoutMs(1_000_000, 0), 20_000);
  assert.equal(sendTimeoutMs(10_000, 0), 5_000);
  assert.equal(sendTimeoutMs(1_999, 0), null);
  assert.equal(sendTimeoutMs(2_000, 0), 1_000);
  assert.equal(sendTimeoutMs(null, 0), null);
  const now = 1_000_000;
  for (const validUntilMs of [now - 1, now + 1_500, null]) {
    const { transport, calls, dir, codexHome } = setup({
      qualified: true, now: () => now,
      responses: { sendIfLoaded: { submitted: true } },
    });
    await assert.rejects(
      transport.sendIfLoaded(
        { ...sendArgs(dir, codexHome), validUntilMs }),
      (err) => err.code === "permit_expired" &&
        err.provenNotSubmitted === true,
    );
    assert.equal(calls.length, 0);
  }
});

test("spawn grant narrows a far deadline before spawn", async () => {
  const now = 1_000_000;
  assert.equal(
    spawnGrantValidUntilMs(now + 600_000, now),
    now + SEND_SPAWN_GRANT_MAX_MS,
  );
  assert.equal(spawnGrantValidUntilMs(now + 10_000, now), now + 10_000);
  assert.equal(spawnGrantValidUntilMs(now + 1_500, now), null);
  const { transport, calls, dir, codexHome } = setup({
    qualified: true, now: () => now,
    responses: { sendIfLoaded: { submitted: true } },
  });
  await transport.sendIfLoaded({
    ...sendArgs(dir, codexHome), validUntilMs: now + 600_000,
  });
  // The helper never receives the full lease-lifetime grant.
  assert.equal(
    calls[0].request.validUntilMs, now + SEND_SPAWN_GRANT_MAX_MS);
});

test("send outcome mapping: false/refused proven, unknown ambiguous", async () => {
  const notLoaded = setup({
    qualified: true,
    responses: { sendIfLoaded: { submitted: false } },
  });
  await assert.rejects(
    notLoaded.transport.sendIfLoaded(
      sendArgs(notLoaded.dir, notLoaded.codexHome)),
    (err) => err.code === "thread_not_loaded" &&
      err.provenNotSubmitted === true,
  );
  const weird = setup({
    qualified: true,
    responses: { sendIfLoaded: { turn: { id: "x" } } },
  });
  await assert.rejects(
    weird.transport.sendIfLoaded(sendArgs(weird.dir, weird.codexHome)),
    (err) => err.code === "submit_ambiguous" &&
      err.provenNotSubmitted === false,
  );
});

const observedThread = () => ({
  id: "thread-1", cwd: "/ws", model: "model-a",
  policy: {
    sandbox: "readOnly", approval: "on-request",
    networkAccess: false, mcpServers: ["docs"], hookTrust: "trusted",
  },
});

test("readThread passes through live-observed model/policy frozen", async () => {
  const observed = observedThread();
  const { transport } = setup({
    qualified: true,
    responses: { readThread: { thread: observed } },
  });
  const thread = await transport.readThread({
    homeIdentity: "home-hash-2", threadId: "thread-1",
  });
  assert.equal(thread.threadId, "thread-1");
  assert.equal(thread.homeIdentity, "home-hash-2");
  assert.equal(thread.workspaceCwd, "/ws");
  assert.equal(thread.model, "model-a");
  assert.deepEqual(thread.policy, observed.policy);
  // Frozen copy, not the helper's objects: later mutation of the
  // observed value cannot rewrite what preflight was handed.
  assert.notEqual(thread.policy, observed.policy);
  assert.notEqual(thread.policy.mcpServers, observed.policy.mcpServers);
  assert.equal(Object.isFrozen(thread), true);
  assert.equal(Object.isFrozen(thread.policy), true);
  assert.equal(Object.isFrozen(thread.policy.mcpServers), true);
  observed.policy.sandbox = "dangerFullAccess";
  observed.policy.mcpServers.push("evil");
  assert.equal(thread.policy.sandbox, "readOnly");
  assert.deepEqual(thread.policy.mcpServers, ["docs"]);

  // hookTrust null (unobserved) and empty mcpServers are valid.
  const bare = observedThread();
  bare.policy = { ...bare.policy, mcpServers: [], hookTrust: null };
  const second = setup({
    qualified: true,
    responses: { readThread: { thread: bare } },
  });
  const again = await second.transport.readThread({
    homeIdentity: "home-hash-2", threadId: "thread-1",
  });
  assert.equal(again.policy.hookTrust, null);
  assert.deepEqual(again.policy.mcpServers, []);
});

test("readThread rejects malformed model/policy as unavailable", async () => {
  const patches = [
    { model: undefined }, { model: null }, { model: "" },
    { model: 42 }, { model: {} },
    { policy: undefined }, { policy: null }, { policy: "readOnly" },
    { policy: [] }, { policy: {} },
    ...[
      { sandbox: "" }, { sandbox: null }, { sandbox: 42 },
      { approval: "" }, { approval: undefined }, { approval: true },
      { networkAccess: "false" }, { networkAccess: 0 },
      { networkAccess: undefined },
      { mcpServers: "docs" }, { mcpServers: null },
      { mcpServers: [""] }, { mcpServers: [42] },
      { mcpServers: ["docs", null] },
      { hookTrust: undefined }, { hookTrust: 42 },
      { hookTrust: {} }, { hookTrust: true },
    ].map((policyPatch) => ({
      policy: { ...observedThread().policy, ...policyPatch },
    })),
  ];
  for (const patch of patches) {
    const { transport } = setup({
      qualified: true,
      responses: {
        readThread: { thread: { ...observedThread(), ...patch } },
      },
    });
    await assert.rejects(
      transport.readThread({
        homeIdentity: "home-hash-2", threadId: "thread-1",
      }),
      (err) => err.code === "native_unavailable" &&
        err.provenNotSubmitted === true,
      JSON.stringify(patch),
    );
  }
});

test("readThread rejects thread id mismatch or missing id", async () => {
  for (const id of ["thread-2", undefined, null, ""]) {
    const { transport } = setup({
      qualified: true,
      responses: {
        readThread: { thread: { ...observedThread(), id } },
      },
    });
    await assert.rejects(
      transport.readThread({
        homeIdentity: "home-hash-2", threadId: "thread-1",
      }),
      (err) => err.code === "thread_home_mismatch" &&
        err.provenNotSubmitted === true,
      String(id),
    );
  }
});

test("observeReceipt requires upstream turn agreement", async () => {
  const before = {
    rolloutId: "rollout:thread-1", threadId: "thread-1",
    homeIdentity: "home-hash-2", offset: 100, sequence: 2,
    tailHash: digest("before"),
  };
  const chain = [{
    eventId: digest("event"), sequence: 3, startOffset: 100,
    endOffset: 220, prevHash: before.tailHash,
    eventHash: digest("event-hash"), eventComplete: true,
  }];
  for (const upstreamTurnId of [undefined, "", null]) {
    const { transport } = setup({
      qualified: true,
      responses: {
        observeReceipt: {
          sessionId: "thread-1", payloadText: "hello", chain,
          upstreamTurnId,
        },
      },
    });
    await assert.rejects(
      transport.observeReceipt({
        threadId: "thread-1", homeIdentity: "home-hash-2",
        commandId: "cmd-1", correlationId: "corr-1",
        payloadDigest: digest("hello"), beforeRollout: before,
      }),
      (err) => err.code === "receipt_mismatch" &&
        err.provenNotSubmitted === false,
    );
  }
});
