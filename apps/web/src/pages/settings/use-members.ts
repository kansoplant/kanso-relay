import { useCallback, useEffect, useState } from 'react';
import { describeApiError } from '@/lib/api';
import type { IdentityApi, Invite, InviteRole, Member, MemberRole } from '@/lib/identity-api';

/** State + actions for Settings > Members (M9 Slice 2, narrowed scope). */
export function useMembers(api: IdentityApi) {
  const [members, setMembers] = useState<Member[]>([]);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [currentRole, setCurrentRole] = useState<MemberRole | null>(null);
  const [organizationName, setOrganizationName] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [memberResult, inviteRows] = await Promise.all([api.listMembers(), api.listInvites()]);
      setMembers(memberResult.members);
      setCurrentRole(memberResult.currentRole);
      setOrganizationName(memberResult.organizationName);
      // Narrowed UI: only invites still awaiting an answer (incl. expired,
      // which can be resent). Accepted/revoked history is out of scope.
      setInvites(inviteRows.filter((i) => i.status === 'pending' || i.status === 'expired'));
    } catch (err) {
      setError(describeApiError(err));
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { void load(); }, [load]);

  const run = useCallback(async (id: string, fn: () => Promise<void>, done: string) => {
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(done);
      await load();
      return true;
    } catch (err) {
      setError(describeApiError(err));
      return false;
    } finally {
      setBusyId(null);
    }
  }, [load]);

  const invite = useCallback(
    (email: string, role: InviteRole) =>
      run('invite', async () => { await api.createInvite({ email, role }); },
        `Đã gửi lời mời tới ${email}.`),
    [api, run],
  );
  const resend = useCallback(
    (target: Invite) =>
      run(target.id, () => api.resendInvite(target.id), `Đã gửi lại lời mời tới ${target.email}.`),
    [api, run],
  );
  const revoke = useCallback(
    (target: Invite) =>
      run(target.id, () => api.revokeInvite(target.id), `Đã thu hồi lời mời tới ${target.email}.`),
    [api, run],
  );

  return {
    members, invites, currentRole, organizationName,
    loading, error, notice, busyId, load, invite, resend, revoke,
  };
}
