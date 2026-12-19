import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  IdentityApi, Invite, InviteRole, Member, MemberCapabilities, MemberRole,
} from '@/lib/identity-api';
import { identityErrorMessage, isStepUpError } from '@/lib/member-admin-api';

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
  const [stepUpOpen, setStepUpOpen] = useState(false);
  const pendingRetry = useRef<(() => Promise<boolean>) | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [memberResult, inviteRows, caps] = await Promise.all([
        api.listMembers(), api.listInvites(),
        api.getCapabilities ? api.getCapabilities().catch(() => null) : null,
      ]);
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
  }, [api]);

  useEffect(() => { void load(); }, [load]);

  const run = useCallback(async (
    id: string, fn: () => Promise<void>, done: string,
  ): Promise<boolean> => {
    if (busyId) return false;
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(done);
      await load();
      return true;
    } catch (err) {
      if (isStepUpError(err) && api.stepUp) {
        // Retry exactly once after a fresh step-up proof.
        pendingRetry.current = () => run(id, fn, done);
        setStepUpOpen(true);
        return false;
      }
      setError(identityErrorMessage(err));
      return false;
    } finally {
      setBusyId(null);
    }
  }, [api, busyId, load]);

  const submitStepUp = useCallback(async (code: string) => {
    if (!api.stepUp) return false;
    try {
      await api.stepUp(code);
      setStepUpOpen(false);
      const retry = pendingRetry.current;
      pendingRetry.current = null;
      if (retry) return retry();
      await load();
      return true;
    } catch (err) {
      setError(identityErrorMessage(err));
      return false;
    }
  }, [api, load]);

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
    stepUpOpen, setStepUpOpen, submitStepUp,
  };
}
