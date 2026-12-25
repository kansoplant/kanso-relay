import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Tooltip } from './tooltip';

/**
 * Shared note tooltip: hidden until hover/focus/tap, linked by
 * aria-describedby while open, Escape closes only the tooltip.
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

  it('shows on hover and hides when the pointer leaves', () => {
    render(<Tooltip label="Ghi chú" content="Nội dung ghi chú" />);
    const trigger = screen.getByRole('button', { name: 'Ghi chú' });
    fireEvent.mouseEnter(trigger);
    expect(screen.getByRole('tooltip')).toBeInTheDocument();
    fireEvent.mouseLeave(trigger);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  });
});
