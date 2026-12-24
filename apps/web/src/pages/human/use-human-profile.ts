/**
 * Profile page logic (ES-22: hook thinks, component displays):
 * load the cookie-session profile, save the display name with
 * a toast notice, and wire the step-up coordinator shared by
 * the password / TOTP / session actions.
 */
import {
  useCallback, useEffect, useRef, useState, type FormEvent,
} from 'react';
import { useHumanAuth } from '@/lib/human-auth';
import type { IdentityApi, SettingsProfile } from '@/lib/identity-api';
import { useStepUpCoordinator } from '../settings/use-step-up-coordinator';

export function useHumanProfile(api: IdentityApi) {
  const { api: humanApi, refresh, signOut } = useHumanAuth();
  const [profile, setProfile] = useState<SettingsProfile | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingName, setSavingName] = useState(false);
  const [nameError, setNameError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const coordinator = useStepUpCoordinator({
    stepUp: (code, method) => humanApi.stepUp(code, method ?? 'totp'),
    confirmSensitive: (code, method, action, digest) =>
      humanApi.confirmSensitive(code, method, action, digest),
  });

  const load = useCallback(async () => {
    try {
      const loaded = await api.getSettingsProfile!();
      setProfile(loaded);
      setDisplayName(loaded.displayName ?? '');
      setLoadError(null);
    } catch {
      setLoadError('Không tải được hồ sơ. Kiểm tra kết nối rồi thử lại.');
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
  }, []);

  const onSecurityChanged = useCallback(async () => {
    await load();
    // Gate may now demand step-up (password change) or TOTP
    // re-enrollment (privileged disable): routing decides.
    await refresh();
  }, [load, refresh]);

  const nameDirty = profile !== null && displayName.trim() !== '' &&
    displayName.trim() !== (profile.displayName ?? '');

  async function saveName(event: FormEvent) {
    event.preventDefault();
    if (savingName || !nameDirty) return;
    setSavingName(true);
    setNameError(null);
    try {
      const updated = await api.updateSettingsDisplayName!(
        displayName.trim());
      setProfile(updated);
      setDisplayName(updated.displayName ?? '');
      setToast('Đã lưu thay đổi hồ sơ cá nhân.');
      if (toastTimer.current) clearTimeout(toastTimer.current);
      toastTimer.current = setTimeout(() => setToast(null), 3200);
      await refresh();
    } catch {
      setNameError('Không lưu được tên hiển thị. Thử lại sau.');
    } finally {
      setSavingName(false);
    }
  }

  return {
    profile, displayName, setDisplayName, loadError, load,
    savingName, nameError, nameDirty, saveName, toast,
    coordinator, onSecurityChanged, signOut,
    enableTotp: (password?: string) => humanApi.enableTotp(password),
    confirmTotp: (code: string) => humanApi.stepUp(code, 'totp'),
  };
}
