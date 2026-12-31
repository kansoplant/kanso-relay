// HelperNativeTransport tests with an injected fake helper runner:
// proves the JS<->helper protocol mapping and fail-closed gating,
// never native Windows/Codex behaviour.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { HelperNativeTransport } from "../../src/codex-seam/helper-transport.mjs";
import { assertNativeTransport } from "../../src/codex-seam/native-transport.mjs";

function setup({ qualified = false, responses = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "kanso-helper-"));
  const rolloutPath = join(dir, "rollout.jsonl");
  writeFileSync(
    rolloutPath,
    '{"payload":{"type":"task_complete"}}\n',
  );
  const calls = [];
  const transport = new HelperNativeTransport({
    helperPath: join(dir, "kanso-native-helper"),
    codexHome: join(dir, ".codex-2"),
    workspaceCwd: dir,
    rolloutPath,
    homeIdentity: "home-hash-2",
    qualified,
    helperSha256: qualified ? `sha256:${"a".repeat(64)}` : null,
    run: (request) => {
      calls.push(request);
      const response = responses[request.op];
      if (response instanceof Error) throw response;
      return response ?? {};
    },
  });
  return { transport, calls, rolloutPath };
}

test("unqualified helper is fail-closed but provenance-shaped", () => {
  const { transport } = setup();
  assert.equal(transport.available, false);
  assert.equal(assertNativeTransport(transport), transport);
  assert.equal(transport.describe().relaycast, false);
  assert.equal(transport.describe().nativeLinked, true);
});

test("qualified requires a recorded helper hash", () => {
  assert.throws(
    () => new HelperNativeTransport({
      helperPath: "h", codexHome: "c", workspaceCwd: "w",
      rolloutPath: "r", homeIdentity: "home", qualified: true,
    }),
    /helperSha256/,
  );
});

test("sendIfLoaded carries Hide::Never and the command marker", async () => {
  const { transport, calls } = setup({
    qualified: true,
    responses: { sendIfLoaded: { turn: { id: "turn-1" } } },
  });
  const sent = await transport.sendIfLoaded({
    threadId: "thread-1",
    hide: "Never",
    payload: "hello",
    commandId: "cmd-1",
  });
  assert.equal(sent.submitted, true);
  assert.equal(calls[0].op, "sendIfLoaded");
  assert.equal(calls[0].hide, "Never");
  assert.match(calls[0].text, /\[kanso-command:cmd-1\]/);
  await assert.rejects(
    transport.sendIfLoaded({
      threadId: "thread-1", hide: "Always", payload: "x", commandId: "c",
    }),
    /policy_mismatch/,
  );
});

test("rolloutState maps helper state with snapshot integrity fields", async () => {
  const { transport } = setup({
    responses: {
      rolloutState: {
        idle: true, hiddenWaiting: false, approvalPending: false,
        tornTail: false, lastEvent: "task_complete",
      },
    },
  });
  const state = await transport.rolloutState({
    homeIdentity: "home-hash-2", threadId: "thread-1",
  });
  assert.equal(state.idle, true);
  assert.equal(state.eventComplete, true);
  assert.match(state.tailHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(state.sequence, 1);
});

test("observeReceipt refuses when the marker is absent", async () => {
  const { transport } = setup({
    responses: { observeReceipt: { found: false } },
  });
  await assert.rejects(
    transport.observeReceipt({
      threadId: "thread-1", homeIdentity: "home-hash-2",
      commandId: "cmd-1", correlationId: "corr-1",
      payloadDigest: `sha256:${"b".repeat(64)}`, beforeRollout: null,
    }),
    /receipt_missing/,
  );
});
