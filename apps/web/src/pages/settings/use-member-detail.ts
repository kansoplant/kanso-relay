import { useCallback, useEffect, useState } from 'react';
import type { HumanGrant, IdentityApi, Member } from '@/lib/identity-api';
import { identityErrorMessage } from '@/lib/member-admin-api';
import {
  useStepUpCoordinator, type StepUpCoordinator,
} from './use-step-up-coordinator';

/**
 * Grants + actions for one member's detail dialog (Slice 3).
 * Grants load and every action (role/lock/sessions/grant
 * revoke/create, via `run`) go through the step-up coordinator:
 * the shared Members coordinator when MembersPage passes one,
 * otherwise a dialog-local one the dialog renders itself.
 */
export function useMemberDetail(
  api: IdentityApi, member: Member | null, onChanged: () => Promise<void>,
  coordinator?: StepUpCoordinator,
) {
  const [grants, setGrants] = useState<HumanGrant[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const ownStepUp = useStepUpCoordinator(
    api.stepUp ? {
      stepUp: (code, method) => api.stepUp!(code, method),
      confirmSensitive: api.confirmSensitive
        ? (code, method, action, digest) =>
          api.confirmSensitive!(code, method, action, digest)
        : undefined,
    } : undefined);
  const stepUp = coordinator ?? ownStepUp;
  const { runWithStepUp } = stepUp;

  const load = useCallback(async () => {
    if (!member || !api.listMemberGrants) return;
    setLoading(true);
    setError(null);
    try {
      setGrants(await runWithStepUp(() => api.listMemberGrants!(member.id)));
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [api, member, runWithStepUp]);

  useEffect(() => { void load(); }, [load]);

  const run = useCallback(async (fn: () => Promise<void>, done: string) => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await runWithStepUp(fn);
      setNotice(done);
      await load();
      await onChanged();
      return true;
    } catch (err) {
      setError(identityErrorMessage(err));
      return false;
    } finally {
      setBusy(false);
    }
  }, [busy, load, onChanged, runWithStepUp]);

  return { grants, loading, busy, error, notice, load, run, setError, stepUp };
}
