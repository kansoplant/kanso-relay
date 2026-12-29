// Frozen snapshots of caller input, taken synchronously before any
// queueing (W-A2). A submit may sit in the sidecar lane behind
// another command while the caller still holds — and could mutate —
// the original registration/delivery/permit objects. The wrapper
// therefore copies exactly the bound fields once, freezes the copy,
// and never re-reads the mutable input after enqueue: what was
// verified, permitted and sent is what the snapshot says, even if
// the caller mutates (or a getter changes its answer) afterwards.
// Unknown extra fields are dropped, never carried into the seam.
function freezeCopy(value) {
  return value && typeof value === "object" ? Object.freeze({ ...value }) : value;
}

function stringList(value) {
  return Array.isArray(value) ? Object.freeze([...value]) : value;
}

export function snapshotRegistration(registration) {
  if (!registration || typeof registration !== "object") return registration;
  const policy = registration.policy;
  return Object.freeze({
    recipientId: registration.recipientId,
    generation: registration.generation,
    provider: registration.provider,
    threadId: registration.threadId,
    homeBareName: registration.homeBareName,
    homeIdentity: registration.homeIdentity,
    homeRealPath: registration.homeRealPath,
    workspaceCwd: registration.workspaceCwd,
    poolLease: freezeCopy(registration.poolLease),
    model: registration.model,
    allowedModels: stringList(registration.allowedModels),
    policy:
      policy && typeof policy === "object"
        ? Object.freeze({
            sandbox: policy.sandbox,
            approval: policy.approval,
            networkAccess: policy.networkAccess,
            mcpServers: stringList(policy.mcpServers),
            hookTrust: policy.hookTrust,
          })
        : policy,
  });
}

export function snapshotDelivery(delivery) {
  if (!delivery || typeof delivery !== "object") return delivery;
  return Object.freeze({
    messageId: delivery.messageId,
    attemptId: delivery.attemptId,
    commandId: delivery.commandId,
    correlationId: delivery.correlationId,
    evidenceId: delivery.evidenceId,
    recipientId: delivery.recipientId,
    generation: delivery.generation,
    payload: delivery.payload,
    payloadDigest: delivery.payloadDigest,
  });
}

/** Permit identity only; the binding lives in the permit authority. */
export function snapshotPermitId(input) {
  const permit = input?.permit;
  const permitId =
    typeof permit === "string" ? permit : permit?.permitId ?? input?.permitId;
  return typeof permitId === "string" && permitId.length > 0 ? permitId : null;
}

export function snapshotSubmitInput(input) {
  const source = input && typeof input === "object" ? input : {};
  return Object.freeze({
    registration: snapshotRegistration(source.registration),
    delivery: snapshotDelivery(source.delivery),
    permitId: snapshotPermitId(source),
    parentEnv: freezeCopy(source.parentEnv ?? {}),
  });
}

export function snapshotObserveInput(input) {
  const source = input && typeof input === "object" ? input : {};
  const before = source.beforeRollout ?? source.submission?.beforeRollout;
  return Object.freeze({
    registration: snapshotRegistration(source.registration),
    delivery: snapshotDelivery(source.delivery),
    beforeRollout: freezeCopy(before ?? null),
  });
}
