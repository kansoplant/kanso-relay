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

import { HelperNativeTransport } from "../../src/codex-seam/helper-transport.mjs";
import { assertNativeTransport } from "../../src/codex-seam/native-transport.mjs";

const digest = (data) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}`;

function setup({ qualified = false, responses = {}, helperBytes = "helper-v1" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kanso-helper-"));
  const helperPath = join(dir, "kanso-native-helper");
  writeFileSync(helperPath, helperBytes);
  const rolloutPath = join(dir, "rollout.jsonl");
  const codexHome = join(dir, ".codex-2");
  const calls = [];
  const transport = new HelperNativeTransport({
    helperPath,
    codexHome,
    workspaceCwd: dir,
    rolloutPath,
    homeIdentity: "home-hash-2",
    pid: 4242,
    expectedProcess: { startTime: "01dc0000", executable: "codex.exe" },
    qualified,
    helperSha256: qualified ? digest(helperBytes) : null,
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
});

test("unqualified: every op refuses with zero runner calls", async () => {
  const { transport, calls, dir, codexHome } = setup();
  assert.equal(transport.available, false);
  assert.equal(assertNativeTransport(transport), transport);
  assert.equal(transport.describe().nativeLinked, false);
  assert.equal(transport.describe().relaycast, false);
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
      helperPath: "/h", codexHome: "/c", workspaceCwd: "/w",
      rolloutPath: "/r", homeIdentity: "home", qualified: true,
    }),
    /helperSha256/,
  );
  assert.throws(
    () => new HelperNativeTransport({
      helperPath: "/h", codexHome: "/c", workspaceCwd: "/w",
      rolloutPath: "/r", homeIdentity: "home", run: () => ({}),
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
    codexHome: dir, workspaceCwd: dir, rolloutPath: join(dir, "r"),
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
    responses: { sendIfLoaded: { turn: { id: "turn-1" } } },
  });
  const sent = await transport.sendIfLoaded(sendArgs(dir, codexHome));
  assert.equal(sent.submitted, true);
  assert.equal(calls[0].request.hide, "Never");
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
  assert.equal(calls[0].request.afterOffset, 100);
  assert.equal(calls[0].request.beforeTailHash, before.tailHash);

  const wrongPayload = setup({
    qualified: true,
    responses: {
      observeReceipt: {
        sessionId: "thread-1", payloadText: "other", chain,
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
