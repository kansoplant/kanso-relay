// Native transport port for the production Codex seam
// (activation packet §4C; contract freeze v1).
//
// The real transport is a future Windows artifact linking ONLY the
// Apache-2.0 parts of AgentWorkforce/relay at the frozen pin with
// `default-features=false` (see NOTICE and
// docs/artifact-provenance.md). It may call only the allowlisted
// upstream APIs in contract.mjs SEAM_ALLOWLIST: exact
// process/thread/home verification, loaded-thread/read-thread
// observation, rollout state, and `send_if_loaded` with
// `Hide::Never`. It must never spawn a session, steer, queue-send,
// auto-accept approval, widen sandbox/network/MCP/hook policy,
// change model, or include BUSL-1.1 / telemetry / plugin code.
//
// Until that artifact is built, linked and qualified at Gate 3,
// the only transport shipped here is fail-closed:
// UnavailableNativeTransport reports `native_unavailable` for
// every operation and never simulates a delivered/submitted
// result. Simulated transports belong in tests, clearly named.
import {
  Code, SeamError, UPSTREAM_PIN, assertSeamSurface,
} from "../codex-b/contract.mjs";

/**
 * Provenance a native transport must self-report. The adapter
 * refuses a transport whose pin/features do not match the freeze,
 * so a silently rebuilt or re-pinned binary cannot submit.
 */
export function assertNativeTransport(transport) {
  assertSeamSurface(transport); // required ports + denylist
  if (typeof transport.describe !== "function") {
    throw new TypeError("native transport must report provenance via describe()");
  }
  const info = transport.describe() ?? {};
  if (
    info.repository !== UPSTREAM_PIN.repository ||
    info.revision !== UPSTREAM_PIN.revision ||
    info.features !== UPSTREAM_PIN.features
  ) {
    throw new TypeError(
      "native transport provenance does not match the frozen pin",
    );
  }
  return transport;
}

/**
 * Fail-closed default transport: no native binary is linked in
 * this slice. Every call throws `native_unavailable` proven not
 * submitted, so verify/submit refuse with send count 0 and
 * observe stays in_doubt rather than guessing a receipt.
 */
export class UnavailableNativeTransport {
  available = false;

  describe() {
    return Object.freeze({
      repository: UPSTREAM_PIN.repository,
      revision: UPSTREAM_PIN.revision,
      features: UPSTREAM_PIN.features,
      nativeLinked: false,
      code: Code.NATIVE_UNAVAILABLE,
    });
  }

  #unavailable() {
    throw new SeamError(Code.NATIVE_UNAVAILABLE, {
      provenNotSubmitted: true,
    });
  }

  async loadedThreads() { this.#unavailable(); }
  async readThread() { this.#unavailable(); }
  async verifyProcess() { this.#unavailable(); }
  async rolloutState() { this.#unavailable(); }
  async sendIfLoaded() { this.#unavailable(); }
  async observeReceipt() { this.#unavailable(); }
}
