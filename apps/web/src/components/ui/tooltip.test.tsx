import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { AccessibleDialog } from '../AccessibleDialog';
import { Tooltip } from './tooltip';

/**
 * Shared note tooltip: hidden until hover/focus/tap, linked by
 * aria-describedby while open, Escape closes only the tooltip.
 * Activation toggles the state visible when the gesture
 * started, so focus-then-activate closes and tap-to-open
 * (pointerdown, focus, click) stays open.
 */
describe('Tooltip', () => {
  it('shows the note on focus and tap, hides on Escape', () => {
    render(<Tooltip label="Lý do cấp quyền" content="Quan sát vận hành" />);
    const trigger = screen.getByRole('button',
      { name: 'Lý do cấp quyền' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    fireEvent.focus(trigger);
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveTextContent('Quan sát vận hành');
    expect(trigger).toHaveAttribute('aria-describedby', tooltip.id);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');

    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.click(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('aligns the popup to the trigger end when asked', () => {
    render(<Tooltip label="Ghi chú" content="Nội dung" align="end" />);
    fireEvent.focus(screen.getByRole('button', { name: 'Ghi chú' }));
    expect(screen.getByRole('tooltip').className).toContain('right-0');
  });

  it('shows on hover and hides when the pointer leaves', () => {
    render(<Tooltip label="Ghi chú" content="Nội dung ghi chú" />);
    const trigger = screen.getByRole('button', { name: 'Ghi chú' });
    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.mouseLeave(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('closes on click and on Enter after focus opened it', () => {
    render(<Tooltip label="Ghi chú" content="Nội dung ghi chú" />);
    const trigger = screen.getByRole('button', { name: 'Ghi chú' });

    fireEvent.focus(trigger);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.pointerDown(trigger, { pointerType: 'mouse' });
    fireEvent.click(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'false');

    // Still focused: Enter reopens, Enter again closes.
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(trigger);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    fireEvent.click(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('tap opens and stays open, next tap closes', () => {
    render(<Tooltip label="Ghi chú" content="Nội dung ghi chú" />);
    const trigger = screen.getByRole('button', { name: 'Ghi chú' });

    // Real tap order: pointerdown, focus (opens), click.
    fireEvent.pointerDown(trigger, { pointerType: 'touch' });
    fireEvent.focus(trigger);
    fireEvent.click(trigger);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    fireEvent.pointerDown(trigger, { pointerType: 'touch' });
    fireEvent.click(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    // Synthesized sticky hover after the tap must not reopen it.
    fireEvent.mouseEnter(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('closes on outside press; Escape does not reach the dialog', () => {
    const onDialogKeyDown = vi.fn();
    render(
      <div onKeyDown={onDialogKeyDown}>
        <Tooltip label="Ghi chú" content="Nội dung ghi chú" />
        <button type="button">Ngoài</button>
      </div>,
    );
    const trigger = screen.getByRole('button', { name: 'Ghi chú' });

    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Ngoài' }));
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    fireEvent.focus(trigger);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(onDialogKeyDown).not.toHaveBeenCalled();
  });

  it('Escape goes to a confirm dialog opened over the tooltip', () => {
    function Harness() {
      const [confirm, setConfirm] = useState(true);
      return (
        <>
          <Tooltip label="Ghi chú" content="Nội dung ghi chú" />
          <AccessibleDialog
            open={confirm}
            title="Xác nhận"
            onClose={() => setConfirm(false)}
          >
            <p>Chắc chắn?</p>
          </AccessibleDialog>
        </>
      );
    }
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Ghi chú' });
    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // First Escape: the dialog on top closes, tooltip stays.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('tooltip')).toBeInTheDocument();

    // Second Escape: now the tooltip is topmost and closes.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });

  it('tooltip inside the topmost dialog still owns Escape', () => {
    const onClose = vi.fn();
    render(
      <AccessibleDialog open title="Chi tiết" onClose={onClose}>
        <Tooltip label="Ghi chú" content="Nội dung ghi chú" />
      </AccessibleDialog>,
    );
    fireEvent.focus(screen.getByRole('button', { name: 'Ghi chú' }));
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
