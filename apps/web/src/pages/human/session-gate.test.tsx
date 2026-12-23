/**
 * ADR-0028 UI: Gate B in-place confirmation (park, wrong code
 * keeps context, cancel does not execute, retry exactly once),
 * soft-lock overlay (covers, Escape cannot dismiss, unlock in
 * place), and the genuine-activity heartbeat throttle.
 */
import { useState } from 'react';
import {
  act, fireEvent, render, renderHook, screen, waitFor,
} from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { StepUpDialog } from '../settings/StepUpDialog';
import { useStepUpCoordinator } from '../settings/use-step-up-coordinator';
import { SessionLockOverlay } from './SessionLockOverlay';
import { useSessionActivity } from './use-session-activity';
import type { HumanSessionApi } from '@/lib/human-session-api';

const sensitiveError = () => Object.assign(new Error('confirm'), {
  details: {
    identityCode: 'sensitive_confirmation_required',
    action: 'audit-logs.view',
    payloadDigest: 'digest-1',
  },
});

function CoordinatorHarness({
  confirmSensitive, action,
}: {
  confirmSensitive: (
    code: string, method: 'totp' | 'backup-code',
    action: string, digest: string,
  ) => Promise<void>;
  action: () => Promise<string>;
}) {
  const coordinator = useStepUpCoordinator({
    stepUp: vi.fn(async () => undefined),
    confirmSensitive,
  });
  const [result, setResult] = useState('chưa chạy');
  const [form, setForm] = useState('giữ ngữ cảnh');
  return (
    <>
      <input aria-label="Form đang nhập" value={form}
        onChange={(e) => setForm(e.target.value)} />
      <button type="button" onClick={() => {
        coordinator.runWithStepUp(action)
          .then(setResult, () => setResult('đã hủy'));
      }}>
        Xem Nhật ký
      </button>
      <p>{result}</p>
      <StepUpDialog open={coordinator.open}
        onClose={coordinator.cancel} onSubmit={coordinator.submit} />
    </>
  );
}

describe('Gate B coordinator', () => {
  it('parks, wrong code keeps form, right code retries once', async () => {
    let calls = 0;
    const action = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw sensitiveError();
      return 'đã xem nhật ký';
    });
    const confirmSensitive = vi.fn(async (code: string) => {
      if (code !== '123456') throw new Error('wrong');
    });
    render(<CoordinatorHarness
      confirmSensitive={confirmSensitive} action={action} />);
    fireEvent.click(screen.getByRole('button', { name: 'Xem Nhật ký' }));
    const dialog = await screen.findByRole('dialog');
    expect(screen.getByLabelText('Form đang nhập'))
      .toHaveValue('giữ ngữ cảnh');
    fireEvent.change(
      screen.getByLabelText('Mã xác thực hai lớp'),
      { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(confirmSensitive).toHaveBeenCalled());
    // Wrong code: dialog + form survive, action not retried.
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(action).toHaveBeenCalledTimes(1);
    fireEvent.change(
      screen.getByLabelText('Mã xác thực hai lớp'),
      { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText('đã xem nhật ký'))
      .toBeInTheDocument();
    expect(confirmSensitive).toHaveBeenLastCalledWith(
      '123456', 'totp', 'audit-logs.view', 'digest-1');
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('cancel during in-flight submit invalidates the attempt', async () => {
    let release!: () => void;
    const confirmSensitive = vi.fn(
      () => new Promise<void>((resolve) => { release = resolve; }));
    const action = vi.fn(async (): Promise<string> => {
      throw sensitiveError();
    });
    render(<CoordinatorHarness
      confirmSensitive={confirmSensitive} action={action} />);
    fireEvent.click(screen.getByRole('button', { name: 'Xem Nhật ký' }));
    await screen.findByRole('dialog');
    fireEvent.change(
      screen.getByLabelText('Mã xác thực hai lớp'),
      { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(confirmSensitive).toHaveBeenCalledTimes(1));
    // Cancel while the proof request is still in flight, then let
    // it succeed late: the parked action must not retry.
    fireEvent.click(screen.getByRole('button', { name: /Hủy|Đóng/ }));
    expect(await screen.findByText('đã hủy')).toBeInTheDocument();
    await act(async () => { release(); });
    expect(action).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('cancel rejects without executing again', async () => {
    const action = vi.fn(async (): Promise<string> => {
      throw sensitiveError();
    });
    render(<CoordinatorHarness
      confirmSensitive={vi.fn(async () => undefined)}
      action={action} />);
    fireEvent.click(screen.getByRole('button', { name: 'Xem Nhật ký' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: /Hủy|Đóng/ }));
    expect(await screen.findByText('đã hủy')).toBeInTheDocument();
    expect(action).toHaveBeenCalledTimes(1);
  });
});

describe('SessionLockOverlay', () => {
  it('covers with code box, Escape cannot dismiss, unlock in place', async () => {
    const onUnlock = vi.fn(async (code: string) => code === '123456');
    render(<SessionLockOverlay
      onUnlock={onUnlock} onSignOut={() => undefined} />);
    const dialog = screen.getByRole('dialog', { name: 'Phiên đã khóa mềm' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByText(/không hoạt động trong 60 phút/))
      .toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    const input = screen.getByLabelText('Mã xác thực hai lớp');
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mở khóa' }));
    expect(await screen.findByRole('alert'))
      .toHaveTextContent(/chưa đúng/);
    fireEvent.change(input, { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mở khóa' }));
    await waitFor(() => expect(onUnlock)
      .toHaveBeenLastCalledWith('123456', 'totp'));
  });

  it('Tab cycles inside the lock box only', async () => {
    render(
      <>
        <button type="button">Ngoài overlay</button>
        <SessionLockOverlay
          onUnlock={vi.fn(async () => true)}
          onSignOut={() => undefined} />
      </>);
    const input = screen.getByLabelText('Mã xác thực hai lớp');
    expect(document.activeElement).toBe(input);
    const signOut = screen.getByRole('button', { name: 'Đăng xuất' });
    signOut.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    // Wraps from last focusable back to the first, never outside.
    expect(document.activeElement).not.toBe(
      screen.getByRole('button', { name: 'Ngoài overlay' }));
    expect(screen.getByRole('dialog')
      .contains(document.activeElement)).toBe(true);
    input.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(screen.getByRole('dialog')
      .contains(document.activeElement)).toBe(true);
    // Focus landing outside is pulled back into the box.
    screen.getByRole('button', { name: 'Ngoài overlay' }).focus();
    expect(document.activeElement).toBe(input);
  });
});

describe('useSessionActivity', () => {
  it('heartbeats only on genuine input, throttled', () => {
    vi.useFakeTimers();
    try {
      const activity = vi.fn(async () => undefined);
      const api = { activity } as unknown as HumanSessionApi;
      renderHook(() => useSessionActivity(api, true, () => undefined));
      // No input: no heartbeat (polls never call this hook).
      act(() => { vi.advanceTimersByTime(120_000); });
      expect(activity).not.toHaveBeenCalled();
      fireEvent.pointerDown(window);
      fireEvent.keyDown(window, { key: 'a' });
      fireEvent.wheel(window);
      expect(activity).toHaveBeenCalledTimes(1);
      act(() => { vi.advanceTimersByTime(31_000); });
      fireEvent.pointerDown(window);
      expect(activity).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
