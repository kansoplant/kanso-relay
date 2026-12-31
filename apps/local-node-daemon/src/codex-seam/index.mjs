// Production Codex seam surface (packet §4C). The native
// transport artifact is not built/linked in this slice; the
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
