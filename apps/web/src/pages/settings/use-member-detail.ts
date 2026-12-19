import { useCallback, useEffect, useState } from 'react';
import type { HumanGrant, IdentityApi, Member } from '@/lib/identity-api';
import { identityErrorMessage } from '@/lib/member-admin-api';

/** Grants + actions for one member's detail dialog (Slice 3). */
export function useMemberDetail(
  api: IdentityApi, member: Member | null, onChanged: () => Promise<void>,
) {
  const [grants, setGrants] = useState<HumanGrant[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!member || !api.listMemberGrants) return;
    setLoading(true);
    setError(null);
    try {
      setGrants(await api.listMemberGrants(member.id));
    } catch (err) {
      setError(identityErrorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [api, member]);

  useEffect(() => { void load(); }, [load]);

  const run = useCallback(async (fn: () => Promise<void>, done: string) => {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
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
  }, [busy, load, onChanged]);

  return { grants, loading, busy, error, notice, load, run, setError };
}
