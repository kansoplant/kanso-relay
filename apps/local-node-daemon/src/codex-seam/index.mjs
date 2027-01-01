// Production Codex seam surface (packet §4C). The native
// helper links the pinned agent-relay-node crate (ADR-0047)
// but is uncompiled/unqualified until Windows Gate 3; the
// default transport is fail-closed `native_unavailable`.
export {
  CodexProductionAdapter,
  validateExpectedBinding,
} from "./adapter.mjs";
export {
  UnavailableNativeTransport,
  assertNativeTransport,
} from "./native-transport.mjs";
export { HelperNativeTransport } from "./helper-transport.mjs";
