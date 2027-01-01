/**
 * @vitest-environment happy-dom
 */
import { act, useRef, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModalDialog } from '../components/ModalDialog.js';
import { useModalDialog, type UseModalDialogOptions } from '../hooks/useModalDialog.js';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface HarnessProps extends Omit<UseModalDialogOptions, 'onAfterOpen'> {
  focusInput?: boolean;
  onAfterOpen?: () => void;
  children?: ReactNode;
}

function DialogHarness({ focusInput = false, onAfterOpen, children, ...options }: HarnessProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const { dialogProps } = useModalDialog({
    ...options,
    onAfterOpen: focusInput
      ? () => {
          inputRef.current?.focus();
          onAfterOpen?.();
        }
      : onAfterOpen,
  });

  return (
    <dialog {...dialogProps} aria-label="Test modal">
      {focusInput ? <input ref={inputRef} aria-label="Focused field" /> : null}
      {children}
    </dialog>
  );
}

function mount(element: ReactNode) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);

  const render = (next: ReactNode) => {
    act(() => {
      root.render(next);
    });
  };

  render(element);

  return {
    host,
    render,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      host.remove();
    },
  };
}

function getDialog(host: HTMLElement): HTMLDialogElement {
  const dialog = host.querySelector('dialog');
  if (!(dialog instanceof HTMLDialogElement)) {
    throw new Error('Expected <dialog> element');
  }
  return dialog;
}

function mockDialogRect(dialog: HTMLDialogElement) {
  vi.spyOn(dialog, 'getBoundingClientRect').mockReturnValue({
    left: 100,
    right: 400,
    top: 100,
    bottom: 300,
    width: 300,
    height: 200,
    x: 100,
    y: 100,
    toJSON: () => ({}),
  } as DOMRect);
}

function dispatchPointer(
  target: EventTarget,
  type: 'pointerdown' | 'pointerup',
  x: number,
  y: number,
) {
  const event = new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
  });
  act(() => {
    target.dispatchEvent(event);
  });
}

describe('useModalDialog', () => {
  const originalClosedByDescriptor = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    'closedBy',
  );

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalClosedByDescriptor) {
      Object.defineProperty(HTMLDialogElement.prototype, 'closedBy', originalClosedByDescriptor);
    } else {
      delete (HTMLDialogElement.prototype as unknown as Record<string, unknown>).closedBy;
    }
  });

  it('opens and closes synchronously by default and invokes onAfterOpen', () => {
    const onClose = vi.fn();
    const onAfterOpen = vi.fn();
    const view = mount(<DialogHarness open={false} onClose={onClose} onAfterOpen={onAfterOpen} />);
    const dialog = getDialog(view.host);
    const showModalSpy = vi.spyOn(dialog, 'showModal');
    const closeSpy = vi.spyOn(dialog, 'close');

    expect(showModalSpy).not.toHaveBeenCalled();

    view.render(<DialogHarness open={true} onClose={onClose} onAfterOpen={onAfterOpen} />);
    expect(showModalSpy).toHaveBeenCalledTimes(1);
    expect(onAfterOpen).toHaveBeenCalledTimes(1);
    expect(dialog.open).toBe(true);

    view.render(<DialogHarness open={false} onClose={onClose} onAfterOpen={onAfterOpen} />);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(dialog.open).toBe(false);

    view.unmount();
  });

  it('defers showModal with setTimeout and focuses input in onAfterOpen when deferOpen is true', () => {
    const onClose = vi.fn();
    const view = mount(<DialogHarness open={false} onClose={onClose} deferOpen focusInput />);
    const dialog = getDialog(view.host);
    const input = view.host.querySelector('input');
    const showModalSpy = vi.spyOn(dialog, 'showModal');

    view.render(<DialogHarness open={true} onClose={onClose} deferOpen focusInput />);
    expect(showModalSpy).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(showModalSpy).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(input);

    view.unmount();
  });

  it('cancels deferred showModal if closed before the timeout fires', () => {
    const onClose = vi.fn();
    const view = mount(<DialogHarness open={false} onClose={onClose} deferOpen />);
    const dialog = getDialog(view.host);
    const showModalSpy = vi.spyOn(dialog, 'showModal');

    view.render(<DialogHarness open={true} onClose={onClose} deferOpen />);
    view.render(<DialogHarness open={false} onClose={onClose} deferOpen />);

    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(showModalSpy).not.toHaveBeenCalled();

    view.unmount();
  });

  it('closes on the next animation frame when closeOnNextFrame is true', () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const onClose = vi.fn();
    const view = mount(<DialogHarness open={true} onClose={onClose} closeOnNextFrame />);
    const dialog = getDialog(view.host);
    const closeSpy = vi.spyOn(dialog, 'close');

    expect(dialog.open).toBe(true);

    view.render(<DialogHarness open={false} onClose={onClose} closeOnNextFrame />);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(rafCallbacks).toHaveLength(1);

    act(() => {
      rafCallbacks[0]?.(16);
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(cancelRafSpy).not.toHaveBeenCalled();

    view.unmount();
  });

  it('cancels pending next-frame close if re-opened before the animation frame runs', () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

    const onClose = vi.fn();
    const view = mount(<DialogHarness open={true} onClose={onClose} closeOnNextFrame />);
    const dialog = getDialog(view.host);
    const closeSpy = vi.spyOn(dialog, 'close');

    view.render(<DialogHarness open={false} onClose={onClose} closeOnNextFrame />);
    expect(rafCallbacks).toHaveLength(1);

    view.render(<DialogHarness open={true} onClose={onClose} closeOnNextFrame />);
    expect(cancelRafSpy).toHaveBeenCalledWith(1);
    expect(closeSpy).not.toHaveBeenCalled();

    view.unmount();
  });

  it('prevents Chrome Escape default in capture phase, ignores modified Escape, and delegates to onEscape/onClose', () => {
    const onClose = vi.fn();
    const onEscape = vi.fn();
    const view = mount(
      <DialogHarness open={true} onClose={onClose} preventChromeEscape onEscape={onEscape}>
        <button type="button">Inner</button>
      </DialogHarness>,
    );
    const dialog = getDialog(view.host);
    const button = dialog.querySelector('button')!;

    // Modified Escape should not be prevented or trigger onEscape
    const ctrlEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      button.dispatchEvent(ctrlEscape);
    });
    expect(ctrlEscape.defaultPrevented).toBe(false);
    expect(onEscape).not.toHaveBeenCalled();

    // Plain Escape should be prevented in capture phase and delegated to onEscape
    const plainEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      button.dispatchEvent(plainEscape);
    });
    expect(plainEscape.defaultPrevented).toBe(true);
    expect(onEscape).toHaveBeenCalledTimes(1);
    expect(onEscape).toHaveBeenCalledWith(button);
    expect(onClose).not.toHaveBeenCalled();

    // Native cancel event should be prevented and call onClose
    const cancelEvent = new Event('cancel', { bubbles: false, cancelable: true });
    act(() => {
      dialog.dispatchEvent(cancelEvent);
    });
    expect(cancelEvent.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    view.unmount();
  });

  it('runs Safari closedBy pointer fallback when closedBy is missing and skips it when supported', () => {
    delete (HTMLDialogElement.prototype as unknown as Record<string, unknown>).closedBy;

    const onClose = vi.fn();
    const view = mount(<DialogHarness open={true} onClose={onClose} lightDismiss />);
    const dialog = getDialog(view.host);
    mockDialogRect(dialog);
    const closeSpy = vi.spyOn(dialog, 'close');

    expect(dialog.getAttribute('closedby')).toBe('any');

    // Inside pointerdown -> outside pointerup should NOT close
    dispatchPointer(dialog, 'pointerdown', 200, 200);
    dispatchPointer(dialog, 'pointerup', 50, 50);
    expect(closeSpy).not.toHaveBeenCalled();

    // Outside pointerdown -> inside pointerup should NOT close
    dispatchPointer(dialog, 'pointerdown', 50, 50);
    dispatchPointer(dialog, 'pointerup', 200, 200);
    expect(closeSpy).not.toHaveBeenCalled();

    // Outside pointerdown -> outside pointerup SHOULD close
    dispatchPointer(dialog, 'pointerdown', 50, 50);
    dispatchPointer(dialog, 'pointerup', 50, 50);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    view.unmount();

    // When native closedBy is supported, pointer fallback should not register
    Object.defineProperty(HTMLDialogElement.prototype, 'closedBy', {
      configurable: true,
      get: () => 'any',
    });
    const nativeView = mount(<DialogHarness open={true} onClose={vi.fn()} lightDismiss />);
    const nativeDialog = getDialog(nativeView.host);
    mockDialogRect(nativeDialog);
    const nativeCloseSpy = vi.spyOn(nativeDialog, 'close');

    dispatchPointer(nativeDialog, 'pointerdown', 50, 50);
    dispatchPointer(nativeDialog, 'pointerup', 50, 50);
    expect(nativeCloseSpy).not.toHaveBeenCalled();

    nativeView.unmount();
  });

  it('guards Escape, backdrop pointer dismiss, and close events against nested dialogs', () => {
    delete (HTMLDialogElement.prototype as unknown as Record<string, unknown>).closedBy;

    const onClose = vi.fn();
    const view = mount(
      <DialogHarness
        open={true}
        onClose={onClose}
        closeOnNextFrame
        preventChromeEscape
        lightDismiss
        guardNestedDialogs
        resetReturnValue
      >
        <dialog open data-testid="nested">
          <button type="button">Nested button</button>
        </dialog>
      </DialogHarness>,
    );
    const outerDialog = getDialog(view.host);
    mockDialogRect(outerDialog);
    const nestedDialog = outerDialog.querySelector('dialog')!;
    const nestedButton = nestedDialog.querySelector('button')!;

    // Escape inside nested dialog should NOT be prevented or close outer dialog
    const nestedEscape = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      nestedButton.dispatchEvent(nestedEscape);
    });
    expect(nestedEscape.defaultPrevented).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    // Backdrop click on outer dialog while nested dialog is open should NOT close outer dialog
    dispatchPointer(outerDialog, 'pointerdown', 50, 50);
    dispatchPointer(outerDialog, 'pointerup', 50, 50);
    expect(onClose).not.toHaveBeenCalled();

    // Once nested dialog is closed, backdrop click calls onClose (since closeOnNextFrame is true)
    nestedDialog.removeAttribute('open');
    dispatchPointer(outerDialog, 'pointerdown', 50, 50);
    dispatchPointer(outerDialog, 'pointerup', 50, 50);
    expect(onClose).toHaveBeenCalledTimes(1);

    // When open becomes false, subsequent native close event resets returnValue without calling onClose again
    outerDialog.returnValue = 'saved';
    view.render(
      <DialogHarness
        open={false}
        onClose={onClose}
        closeOnNextFrame
        preventChromeEscape
        lightDismiss
        guardNestedDialogs
        resetReturnValue
      />,
    );
    act(() => {
      outerDialog.dispatchEvent(new Event('close', { bubbles: false }));
    });
    expect(outerDialog.returnValue).toBe('');
    expect(onClose).toHaveBeenCalledTimes(1);

    view.unmount();
  });

  it('resets returnValue on close when resetReturnValue is enabled', () => {
    const onClose = vi.fn();
    const view = mount(<DialogHarness open={true} onClose={onClose} resetReturnValue />);
    const dialog = getDialog(view.host);

    dialog.returnValue = 'confirm';
    act(() => {
      dialog.close();
    });
    expect(dialog.returnValue).toBe('');
    expect(onClose).toHaveBeenCalledTimes(1);

    view.unmount();
  });

  it('ModalDialog wrapper defers open, intercepts Escape, and closes on next frame', () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });

    const onClose = vi.fn();
    const view = mount(
      <ModalDialog open={true} onClose={onClose} aria-labelledby="title-id" className="custom-box">
        <h2 id="title-id">Title</h2>
      </ModalDialog>,
    );
    const dialog = getDialog(view.host);
    const showModalSpy = vi.spyOn(dialog, 'showModal');
    const closeSpy = vi.spyOn(dialog, 'close');

    expect(dialog.getAttribute('aria-labelledby')).toBe('title-id');
    expect(dialog.className).toBe('custom-box');

    act(() => {
      vi.advanceTimersByTime(0);
    });
    expect(showModalSpy).toHaveBeenCalledTimes(1);

    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      dialog.dispatchEvent(escapeEvent);
    });
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    view.render(
      <ModalDialog open={false} onClose={onClose} aria-labelledby="title-id" className="custom-box">
        <h2 id="title-id">Title</h2>
      </ModalDialog>,
    );
    expect(closeSpy).not.toHaveBeenCalled();
    act(() => {
      rafCallbacks[0]?.(16);
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);

    view.unmount();
  });
});
