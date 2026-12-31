// Native transport port for the production Codex seam
// (activation packet §4C; contract freeze v1).
//
// Per ADR-0045 the real transport is the zero-dependency Rust
// helper in native/kanso-native-helper: a reimplementation of the
// allowlisted seam behaviour (contract.mjs SEAM_ALLOWLIST is the
// behaviour allowlist; the frozen pin is a reference, no upstream
// crate is linked — see NOTICE and docs/artifact-provenance.md).
// It joins the existing session via `app-server proxy`, observes
// loaded/read thread, rollout and process, and sends only via
// send_if_loaded with Hide::Never. It must never spawn a session
// or fresh server, steer, queue-send, auto-accept approval, widen
// policy, change model, or include Relaycast (excluded on architecture/provenance grounds).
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
