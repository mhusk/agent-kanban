import {
  useEffect,
  useRef,
  type DialogHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type SyntheticEvent,
} from 'react';
import { isPointOutsideRect } from '../lib/settingsEscape.js';

export interface UseModalDialogOptions {
  open: boolean;
  onClose: () => void;
  deferOpen?: boolean;
  closeOnNextFrame?: boolean;
  preventChromeEscape?: boolean;
  lightDismiss?: boolean;
  guardNestedDialogs?: boolean;
  resetReturnValue?: boolean;
  onAfterOpen?: () => void;
  onEscape?: (target: EventTarget | null) => void;
}

export type ModalDialogElementProps = DialogHTMLAttributes<HTMLDialogElement> & {
  ref: RefObject<HTMLDialogElement | null>;
};

export interface UseModalDialogResult {
  dialogRef: RefObject<HTMLDialogElement | null>;
  dialogProps: ModalDialogElementProps;
}

function isPlainEscape(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}): boolean {
  return event.key === 'Escape' && !event.metaKey && !event.ctrlKey && !event.altKey;
}

export function useModalDialog({
  open,
  onClose,
  deferOpen = false,
  closeOnNextFrame = false,
  preventChromeEscape = false,
  lightDismiss = false,
  guardNestedDialogs = false,
  resetReturnValue = false,
  onAfterOpen,
  onEscape,
}: UseModalDialogOptions): UseModalDialogResult {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onAfterOpenRef = useRef(onAfterOpen);
  onAfterOpenRef.current = onAfterOpen;
  const onEscapeRef = useRef(onEscape);
  onEscapeRef.current = onEscape;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (!open) {
      if (!dialog.open) {
        return;
      }
      if (closeOnNextFrame) {
        // Close on the next frame. Closing during Escape's cancel event navigates Chrome to about:blank.
        const frame = window.requestAnimationFrame(() => {
          if (dialog.open) {
            dialog.close();
          }
        });
        return () => window.cancelAnimationFrame(frame);
      }
      dialog.close();
      return;
    }

    const cleanups: Array<() => void> = [];

    if (preventChromeEscape) {
      const stopEscape = (event: KeyboardEvent) => {
        if (!isPlainEscape(event)) {
          return;
        }
        if (
          guardNestedDialogs &&
          event.target instanceof Element &&
          event.target.closest('dialog') !== dialog
        ) {
          return;
        }
        event.preventDefault();
      };
      dialog.addEventListener('keydown', stopEscape, true);
      cleanups.push(() => dialog.removeEventListener('keydown', stopEscape, true));
    }

    // Fallback light-dismiss for browsers without native `closedby="any"` (e.g., Safari)
    if (lightDismiss && !('closedBy' in HTMLDialogElement.prototype)) {
      let pressedOutside = false;
      const isBackdropPointer = (event: PointerEvent): boolean => {
        if (
          guardNestedDialogs &&
          (event.target !== dialog || Boolean(dialog.querySelector('dialog[open]')))
        ) {
          return false;
        }
        return isPointOutsideRect(
          { x: event.clientX, y: event.clientY },
          dialog.getBoundingClientRect(),
        );
      };
      const onPointerDown = (event: PointerEvent) => {
        pressedOutside = isBackdropPointer(event);
      };
      const onPointerUp = (event: PointerEvent) => {
        if (pressedOutside && isBackdropPointer(event)) {
          if (closeOnNextFrame) {
            onCloseRef.current();
          } else {
            dialog.close();
          }
        }
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      cleanups.push(() => {
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      });
    }

    if (deferOpen) {
      const timer = window.setTimeout(() => {
        if (!dialog.open) {
          dialog.showModal();
        }
        onAfterOpenRef.current?.();
      }, 0);
      cleanups.push(() => window.clearTimeout(timer));
    } else {
      if (!dialog.open) {
        dialog.showModal();
      }
      onAfterOpenRef.current?.();
    }

    return () => {
      for (const cleanup of cleanups) {
        cleanup();
      }
    };
  }, [open, deferOpen, closeOnNextFrame, preventChromeEscape, lightDismiss, guardNestedDialogs]);

  const dialogProps: ModalDialogElementProps = {
    ref: dialogRef,
    ...(lightDismiss ? ({ closedby: 'any' } as Record<string, string>) : {}),
    ...(preventChromeEscape
      ? {
          onCancel: (event: SyntheticEvent<HTMLDialogElement>) => {
            if (guardNestedDialogs && event.target !== event.currentTarget) {
              return;
            }
            event.preventDefault();
            onCloseRef.current();
          },
          onKeyDown: (event: ReactKeyboardEvent<HTMLDialogElement>) => {
            if (!isPlainEscape(event)) {
              return;
            }
            if (
              guardNestedDialogs &&
              event.target instanceof Element &&
              event.target.closest('dialog') !== dialogRef.current
            ) {
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            if (onEscapeRef.current) {
              onEscapeRef.current(event.target);
            } else {
              onCloseRef.current();
            }
          },
        }
      : {}),
    onClose: (event: SyntheticEvent<HTMLDialogElement>) => {
      if (guardNestedDialogs && event.target !== event.currentTarget) {
        return;
      }
      if (resetReturnValue) {
        event.currentTarget.returnValue = '';
      }
      if (guardNestedDialogs && !openRef.current) {
        return;
      }
      onCloseRef.current();
    },
  };

  return { dialogRef, dialogProps };
}
