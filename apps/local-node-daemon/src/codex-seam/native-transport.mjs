// Native transport port for the production Codex seam
// (activation packet §4C; contract freeze v1).
//
// Per ADR-0047 the real transport is the Rust helper in
// native/kanso-native-helper, directly linking the pinned
// agent-relay-node crate (default-features=false; allowlist in
// contract.mjs SEAM_ALLOWLIST). It joins the existing session
// through the upstream proxy, observes loaded/read thread,
// rollout and process, and sends only via send_if_loaded with
// Hide::Never. It must never spawn a session or fresh server,
// steer, queue-send, auto-accept approval, widen policy or
// change model. The Relaycast Rust client SDK sits in the
// upstream build graph only; no client is instantiated and no
// second server/queue enters the artifact.
//
// Capability is observed, not asserted: the builder spawns the
// digest-matched helper's describe and only a full match
// qualifies it (launcher/helper-describe.mjs). Until then the
// shipped default is fail-closed: UnavailableNativeTransport
// reports native_unavailable for every operation and never
// simulates a delivered/submitted result. Simulated transports
// belong in tests, clearly named.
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
  // An unobserved/unavailable transport claims no provenance and
  // cannot submit (available is false); that is honest, not a
  // pin mismatch. A transport that does report provenance must
  // match the freeze exactly.
  if (info.code === Code.NATIVE_UNAVAILABLE &&
      transport.available !== true) {
    return transport;
  }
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
    // No helper observed: claim nothing but unavailability.
    return Object.freeze({ code: Code.NATIVE_UNAVAILABLE });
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
