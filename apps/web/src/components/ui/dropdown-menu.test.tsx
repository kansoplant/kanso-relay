import { useState } from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AccessibleDialog } from '../AccessibleDialog';
import tokensCss from '../../styles/tokens.css?raw';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './dropdown-menu';


// jsdom has no PointerEvent; without it fireEvent drops `button`, and
// Radix (correctly) ignores a pointerdown whose button is not 0.
// Minimal shim so pointer interaction is exercised, not bypassed.
class PointerEventShim extends MouseEvent {
  pointerId: number;
  pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 0;
    this.pointerType = init.pointerType ?? '';
  }
}
window.PointerEvent = PointerEventShim as typeof PointerEvent;
window.HTMLElement.prototype.hasPointerCapture ??= () => false;
window.HTMLElement.prototype.setPointerCapture ??= () => {};
window.HTMLElement.prototype.releasePointerCapture ??= () => {};
window.HTMLElement.prototype.scrollIntoView ??= () => {};

function Harness({ onSelect = vi.fn() }: { onSelect?: (name: string) => void }) {
  const [checked, setChecked] = useState(false);
  const [radio, setRadio] = useState('a');
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button">Hành động</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <DropdownMenuLabel>Agent</DropdownMenuLabel>
        <DropdownMenuItem onSelect={() => onSelect('edit')}>Chỉnh sửa</DropdownMenuItem>
        <DropdownMenuItem disabled onSelect={() => onSelect('disabled')}>
          Tạm dừng (đã tắt)
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onSelect('rename')}>Đổi tên</DropdownMenuItem>
        <DropdownMenuCheckboxItem checked={checked} onCheckedChange={setChecked}>
          Hiện chi tiết
        </DropdownMenuCheckboxItem>
        <DropdownMenuRadioGroup value={radio} onValueChange={setRadio}>
          <DropdownMenuRadioItem value="a">Chế độ A</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="b">Chế độ B</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={() => onSelect('revoke')}>
          Thu hồi token
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function openMenu() {
  const trigger = screen.getByRole('button', { name: 'Hành động' });
  // Radix toggles on pointerdown; a following click would close it again.
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  return trigger;
}

describe('DropdownMenu (Radix)', () => {
  it('trigger exposes menu semantics and opens on click', async () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    openMenu();
    expect(await screen.findByRole('menu')).toBeInTheDocument();
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('menuitem', { name: 'Chỉnh sửa' })).toBeInTheDocument();
    expect(screen.getByRole('separator')).toBeInTheDocument();
  });

  it('selecting an item fires onSelect, closes, and returns focus to trigger', async () => {
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);
    const trigger = openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Chỉnh sửa' }));
    expect(onSelect).toHaveBeenCalledWith('edit');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it('disabled item cannot be selected and does not fire onSelect', async () => {
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);
    openMenu();
    const disabled = await screen.findByRole('menuitem', { name: /Tạm dừng/ });
    expect(disabled).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(disabled);
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it('destructive item is marked and separated from the safe group', async () => {
    render(<Harness />);
    openMenu();
    const danger = await screen.findByRole('menuitem', { name: 'Thu hồi token' });
    expect(danger).toHaveAttribute('data-variant', 'destructive');
    const separator = screen.getByRole('separator');
    expect(
      separator.compareDocumentPosition(danger) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('keyboard: ArrowDown opens, arrows/Home/End move, Escape closes + refocuses', async () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    await waitFor(() => expect(first).toHaveFocus());
    // Disabled item is skipped by arrow navigation.
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    const rename = screen.getByRole('menuitem', { name: 'Đổi tên' });
    await waitFor(() => expect(rename).toHaveFocus());
    fireEvent.keyDown(rename, { key: 'End' });
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: 'Thu hồi token' })).toHaveFocus(),
    );
    fireEvent.keyDown(document.activeElement!, { key: 'Home' });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it('typeahead jumps to the matching item', async () => {
    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: 't' });
    await waitFor(() =>
      expect(screen.getByRole('menuitem', { name: 'Thu hồi token' })).toHaveFocus(),
    );
  });

  it('outside pointer down closes without selecting', async () => {
    const onSelect = vi.fn();
    render(
      <div>
        <Harness onSelect={onSelect} />
        <button type="button">Bên ngoài</button>
      </div>,
    );
    const outside = screen.getByRole('button', { name: 'Bên ngoài' });
    openMenu();
    expect(await screen.findByRole('menu')).toBeInTheDocument();
    // Modal menu aria-hides the rest of the page; keep the node reference.
    fireEvent.pointerDown(outside, { button: 0, pointerType: 'mouse' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('checkbox and radio items expose checked state and toggle', async () => {
    render(<Harness />);
    openMenu();
    const checkbox = await screen.findByRole('menuitemcheckbox', { name: 'Hiện chi tiết' });
    expect(checkbox).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(checkbox);
    // Radix keeps the menu open for checkbox items by default? It closes;
    // reopen either way and assert the persisted state.
    if (!screen.queryByRole('menu')) openMenu();
    expect(
      await screen.findByRole('menuitemcheckbox', { name: 'Hiện chi tiết' }),
    ).toHaveAttribute('aria-checked', 'true');
    const radioB = screen.getByRole('menuitemradio', { name: 'Chế độ B' });
    expect(radioB).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(radioB);
    if (!screen.queryByRole('menu')) openMenu();
    expect(await screen.findByRole('menuitemradio', { name: 'Chế độ B' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
  });

  it('IME composition: Enter/Escape during composition do not activate or close', async () => {
    const onSelect = vi.fn();
    render(<Harness onSelect={onSelect} />);
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: 'Enter', isComposing: true });
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(first, { key: 'Escape', isComposing: true });
    expect(screen.getByRole('menu')).toBeInTheDocument();
    // After composition ends, Escape works normally again.
    fireEvent.keyDown(first, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
  });

  it('menu inside a dialog: first Escape closes only the menu, second closes dialog', async () => {
    const onClose = vi.fn();
    render(
      <AccessibleDialog open title="Chi tiết agent" onClose={onClose}>
        <Harness />
      </AccessibleDialog>,
    );
    openMenu();
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    first.focus();
    fireEvent.keyDown(first, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    // Target is the document itself (no closest()) — must still close.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  it('Tab closes the menu and moves focus to the next focusable after the trigger', async () => {
    const onSelect = vi.fn();
    render(
      <div>
        <button type="button">Trước</button>
        <Harness onSelect={onSelect} />
        <button type="button">Sau</button>
      </div>,
    );
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: 'Tab' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(onSelect).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Sau' })).toHaveFocus();
  });

  it('Shift+Tab closes the menu and moves focus to the previous focusable', async () => {
    render(
      <div>
        <button type="button">Trước</button>
        <Harness />
        <button type="button">Sau</button>
      </div>,
    );
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Trước' })).toHaveFocus();
  });

  it('Tab inside a dialog stays in the dialog and wraps to its first control', async () => {
    const onClose = vi.fn();
    render(
      <AccessibleDialog open title="Chi tiết agent" onClose={onClose}>
        <Harness />
      </AccessibleDialog>,
    );
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    await waitFor(() => expect(first).toHaveFocus());
    // The trigger is the dialog's last tabbable control, so Tab wraps to
    // the dialog's first control (the close button) instead of escaping.
    fireEvent.keyDown(first, { key: 'Tab' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Đóng' })).toHaveFocus();
  });

  it('Tab skips invalid candidates: tabindex=-1, display:none, disabled fieldset, inert', async () => {
    render(
      <div>
        <Harness />
        <button type="button" tabIndex={-1}>Tabindex âm</button>
        <div style={{ display: 'none' }}>
          <button type="button">Ẩn display</button>
        </div>
        <fieldset disabled>
          <button type="button">Fieldset tắt</button>
        </fieldset>
        <div ref={(el) => el?.setAttribute('inert', '')}>
          <button type="button">Inert</button>
        </div>
        <button type="button">Sau hợp lệ</button>
      </div>,
    );
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: 'Tab' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Sau hợp lệ' })).toHaveFocus();
  });

  it('Shift+Tab skips invalid candidates before the trigger', async () => {
    render(
      <div>
        <button type="button">Trước hợp lệ</button>
        <div ref={(el) => el?.setAttribute('inert', '')}>
          <button type="button">Inert</button>
        </div>
        <fieldset disabled>
          <input aria-label="Fieldset tắt" />
        </fieldset>
        <div style={{ display: 'none' }}>
          <button type="button">Ẩn display</button>
        </div>
        <button type="button" tabIndex={-1}>Tabindex âm</button>
        <Harness />
      </div>,
    );
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Trước hợp lệ' })).toHaveFocus();
  });

  it('Tab exit falls back to the trigger when the target is disabled as the menu closes', async () => {
    const sauRef: { current: HTMLButtonElement | null } = { current: null };
    render(
      <div>
        <DropdownMenu
          onOpenChange={(open) => {
            if (!open && sauRef.current) sauRef.current.disabled = true;
          }}
        >
          <DropdownMenuTrigger asChild>
            <button type="button">Hành động</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Chỉnh sửa</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <button type="button">Sau</button>
      </div>,
    );
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    sauRef.current = screen.getByRole('button', { name: 'Sau' }) as HTMLButtonElement;
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: 'Tab' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it('Tab exit falls back safely when focusing the target throws', async () => {
    const sauRef: { current: HTMLButtonElement | null } = { current: null };
    render(
      <div>
        <DropdownMenu
          onOpenChange={(open) => {
            if (!open) {
              if (sauRef.current) {
                sauRef.current.focus = () => {
                  throw new Error('focus failed');
                };
              }
            }
          }}
        >
          <DropdownMenuTrigger asChild>
            <button type="button">Hành động</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Chỉnh sửa</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <button type="button">Sau</button>
      </div>,
    );
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    sauRef.current = screen.getByRole('button', { name: 'Sau' }) as HTMLButtonElement;
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: 'Tab' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it('Tab exit inside a dialog falls back to the dialog when every control is disabled on close', async () => {
    const refs: { close: HTMLButtonElement | null; trigger: HTMLButtonElement | null } = {
      close: null,
      trigger: null,
    };
    render(
      <AccessibleDialog open title="Chi tiết agent" onClose={vi.fn()}>
        <DropdownMenu
          onOpenChange={(open) => {
            if (!open) {
              if (refs.close) refs.close.disabled = true;
              if (refs.trigger) refs.trigger.disabled = true;
            }
          }}
        >
          <DropdownMenuTrigger asChild>
            <button type="button">Hành động</button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Chỉnh sửa</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </AccessibleDialog>,
    );
    const trigger = screen.getByRole('button', { name: 'Hành động' });
    refs.trigger = trigger as HTMLButtonElement;
    refs.close = screen.getByRole('button', { name: 'Đóng' }) as HTMLButtonElement;
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const first = await screen.findByRole('menuitem', { name: 'Chỉnh sửa' });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: 'Tab' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(screen.getByRole('dialog')).toHaveFocus();
  });

  it('stacking: S1 layer order header<footer<menu<toast<dialog', async () => {
    const z = (name: string) =>
      Number(new RegExp(`--z-${name}:\\s*(\\d+)`).exec(tokensCss)?.[1]);
    expect(z('mobile-header')).toBe(30);
    expect(z('readonly-footer')).toBe(40);
    expect(z('mobile-menu')).toBe(50);
    expect(z('toast')).toBe(60);
    expect(z('dialog')).toBe(70);
    expect(z('popover')).toBeGreaterThan(z('modal'));
    expect(z('modal')).toBeGreaterThan(z('toast'));
    render(
      <AccessibleDialog open title="Chi tiết agent" onClose={vi.fn()}>
        <Harness />
      </AccessibleDialog>,
    );
    openMenu();
    const menu = await screen.findByRole('menu');
    expect(menu.className).toContain('z-[var(--z-popover)]');
  });
});
