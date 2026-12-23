import { useCallback, useEffect, useState } from 'react';
import type {
  IdentityApi, Invite, InviteRole, Member, MemberCapabilities, MemberRole,
} from '@/lib/identity-api';
import { identityErrorMessage, isStepUpError } from '@/lib/member-admin-api';
import { useStepUpCoordinator } from './use-step-up-coordinator';

/** State + actions for Settings > Members (Slice 2 + Slice 3). */
export function useMembers(api: IdentityApi) {
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [currentRole, setCurrentRole] = useState<MemberRole | null>(null);
  const [capabilities, setCapabilities] = useState<MemberCapabilities | null>(null);
  const [organizationName, setOrganizationName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // One coordinator for the whole Members surface: initial reads,
  // invite actions and (via MembersPage) the member detail dialog
  // all park on the same StepUpDialog and retry exactly once.
  const stepUp = useStepUpCoordinator(
    api.stepUp ? {
      stepUp: (code, method) => api.stepUp!(code, method),
      confirmSensitive: api.confirmSensitive
        ? (code, method, action, digest) =>
          api.confirmSensitive!(code, method, action, digest)
        : undefined,
    } : undefined);
  const { runWithStepUp } = stepUp;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [memberResult, inviteRows, caps] = await runWithStepUp(() =>
        Promise.all([
          api.listMembers(), api.listInvites(),
          api.getCapabilities
            ? api.getCapabilities().catch((err: unknown) => {
              // Capabilities degrade to the members payload role, but
              // a step-up demand must retry the whole initial load.
              if (isStepUpError(err)) throw err;
              return null;
            })
            : null,
        ]));
      setMembers(memberResult.members);
      setCurrentRole(caps?.role ?? memberResult.currentRole);
      setCapabilities(caps);
      setOrganizationName(memberResult.organizationName);
      setInvites(inviteRows.filter(
        (i) => i.status === 'pending' || i.status === 'expired'));
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [api, runWithStepUp]);

  useEffect(() => { void load(); }, [load]);

  const run = useCallback(async (
    id: string, fn: () => Promise<void>, done: string,
  ): Promise<boolean> => {
    if (busyId) return false;
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      await runWithStepUp(fn);
      setNotice(done);
      await load();
      return true;
    } catch (err) {
      setError(identityErrorMessage(err));
      return false;
    } finally {
      setBusyId(null);
    }
  }, [busyId, load, runWithStepUp]);

  const invite = useCallback(
    (email: string, role: InviteRole, threadIds: string[] = [],
      grantExpiresAt?: string) =>
      run('invite', async () => {
        await api.createInvite({ email, role, threadIds, grantExpiresAt });
      }, `Đã gửi lời mời tới ${email}.`),
    [api, run],
  );
  const resend = useCallback(
    (target: Invite) =>
      run(target.id, () => api.resendInvite(target.id),
        `Đã gửi lại lời mời tới ${target.email}.`),
    [api, run],
  );
  const revoke = useCallback(
    (target: Invite) =>
      run(target.id, () => api.revokeInvite(target.id),
        `Đã thu hồi lời mời tới ${target.email}.`),
    [api, run],
  );

  return {
    members, invites, currentRole, capabilities, organizationName,
    loading, error, notice, busyId, load, invite, resend, revoke,
    stepUp,
  };
}
