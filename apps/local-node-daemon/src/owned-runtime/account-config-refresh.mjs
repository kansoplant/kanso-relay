// Operator-config consumption through the ownership
// boundary (P1-5, plan v0.7 §4/§6): a CLI commit that
// disables the running account/group is a new validated
// config revision the daemon must consume, not a frozen
// snapshot it heartbeats past. The refresher re-reads the
// validated operator config at claim/final-frame/heartbeat
// gates, publishes changed accountGroups into the running
// registry (refreshGroups), and reports an authority
// blocker when the current reservation's group/account is
// disabled, removed, quarantined, barrier-blocked, or its
// binding/stateRoot/home/declared facts changed. The
// caller fences (stop claims, invalidate approvals,
// retire) on that blocker.
//
// Bounded post-spawn residual, explicit: detection happens
// at the next gate/heartbeat/approval decision, and a
// turn frame already forwarded inside its 25s send grant
// cannot be recalled by a later disable. Disable is never
// described as instant revocation of a forwarded frame.
import { accountGroupsRevision }
  from "./account-groups.mjs";

const declaredOf = (cfg) => {
  const owned = cfg?.ownedRuntime;
  if (!owned) return null;
  return {
    accountId: owned.accountId,
    homeIdentity: owned.homeIdentity,
    accountHomeIdentity: owned.accountHomeIdentity,
    homeRef: owned.homeRef,
    homeBareName: owned.homeBareName,
    codexHome: owned.codexHome,
  };
};

export function createAccountConfigRefresher({
  initialCfg, loadCurrent = null, registry,
  getCurrentReservation = () => null,
  onAuthorityLost = () => {}, now = () => Date.now(),
} = {}) {
  const recipient = initialCfg?.recipientAgentId;
  let consumedRevision = accountGroupsRevision(
    initialCfg?.ownedRuntime?.accountGroups ?? [],
    declaredOf(initialCfg));
  let lastBlocker = null;
  let lastCheckedAtMs = null;
  let authorityLostCode = null;

  function authorityBlockerForCurrent() {
    const current = getCurrentReservation();
    if (!current?.reservation?.reservationId) return null;
    const facts = registry.accountAuthorityFacts(
      current.reservation.reservationId);
    if (!facts) return "reservation_unknown";
    if (!facts.groupEnabled) return "account_group_disabled";
    if (!facts.accountEnabled) return "account_disabled";
    if (facts.status === "quarantined") {
      return "account_quarantined";
    }
    if (facts.status === "disabled") return "account_disabled";
    if (facts.reservationState === "unresolved") {
      return "reservation_unresolved";
    }
    return facts.barrierBlocker;
  }

  function finish(code, changed = false) {
    lastBlocker = code;
    lastCheckedAtMs = now();
    if (code && getCurrentReservation() &&
        authorityLostCode !== code) {
      authorityLostCode = code;
      try { onAuthorityLost(code); } catch { /* fence path */ }
    }
    if (!code) authorityLostCode = null;
    return { ok: code === null, code, changed,
      revision: consumedRevision,
      configured: typeof loadCurrent === "function" };
  }

  function refresh() {
    if (typeof loadCurrent !== "function") {
      // No operator-config source wired (direct runtime
      // construction): registry facts still fence, and
      // status reports configured:false. The production
      // entrypoint always wires the operator config.
      return finish(authorityBlockerForCurrent());
    }
    let current;
    try {
      current = loadCurrent();
    } catch (err) {
      return finish(
        typeof err?.code === "string" &&
          /^[a-z][a-z0-9_]*$/.test(err.code)
          ? err.code : "account_config_unavailable");
    }
    if (!current?.ownedRuntime ||
        current.recipientAgentId !== recipient) {
      return finish("account_group_authority_changed");
    }
    if (!current.enabled || current.mode === "disabled") {
      return finish("operator_disabled");
    }
    if (current.mode !== "single_route") {
      return finish("mode_changed");
    }
    const revision = accountGroupsRevision(
      current.ownedRuntime.accountGroups, declaredOf(current));
    let changed = false;
    if (revision !== consumedRevision) {
      try {
        registry.refreshGroups(
          current.ownedRuntime.accountGroups);
      } catch (err) {
        return finish(err?.code ??
          "account_group_authority_changed");
      }
      consumedRevision = revision;
      changed = true;
    }
    // Binding group disabled/removed blocks new claims
    // even before a reservation exists.
    const group = registry.groupForBinding(recipient);
    if (!group) return finish("account_group_unknown", changed);
    if (!group.enabled) {
      return finish("account_group_disabled", changed);
    }
    return finish(authorityBlockerForCurrent(), changed);
  }

  return Object.freeze({
    refresh,
    blocker: () => refresh().code,
    status: () => ({
      configured: typeof loadCurrent === "function",
      consumedRevision, lastBlocker, lastCheckedAtMs,
      // Explicit bounded residual (see header): next-gate
      // detection, forwarded frames inside the 25s grant
      // are not recalled.
      postSpawnResidual:
        "next_gate_or_heartbeat; forwarded_frame_not_recalled",
    }),
  });
}
