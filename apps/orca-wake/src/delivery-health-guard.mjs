// Apply the same health and post-observation generation gates to direct and
// deferred delivery. Queue age is advisory; explicit failures still hand off.
export function createDeliveryHealthGuard({ evaluate, lease, knownTerminals,
  handoff, rotate, diagnostic, autoLaunchEnabled }) {
  return async function guard({ handle, text, meta = {}, epoch, pending = false,
    verifyGeneration = true, allowAbsentRotation = true }) {
    const current = lease();
    const owned = current?.handle === handle;
    const gate = await evaluate({
      handle,
      profile: owned ? current.profile : knownTerminals[handle] ?? null,
      adapterManaged: owned,
      leaseId: owned ? current.leaseId : null,
      deliveryKey: meta.entryId ?? meta.messageId ?? null,
    });
    // Pool/status reads are asynchronous. Never act on an epoch fenced while
    // observing health. Bootstrap receipt handling owns its separate gate.
    const changed = verifyGeneration ? handoff?.deliveryGate(handle, epoch) : null;
    if (changed) return changed;
    if (gate.attention) diagnostic(gate.code, {
      action: 'notify_existing', handle, entryId: meta.entryId ?? meta.messageId ?? null,
    });
    if (gate.healthy) return null;
    if (gate.action === 'rotate') return rotate(gate.code, text, meta);
    if (gate.code === 'terminal_absent') {
      if (!allowAbsentRotation) return null; // Launched-pending path verifies exit/grace.
      if (owned && autoLaunchEnabled) return rotate('terminal_exited_early', text, meta);
    }
    diagnostic(gate.code, { action: gate.action });
    return { ok: false, code: gate.code, action: gate.action,
      ...(pending ? { pending: true, handle } : {}) };
  };
}
