import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import type { User } from '@agent-kanban/shared';
import { isPointOutsideRect } from '../lib/settingsEscape.js';
import { SettingsPage } from '../pages/SettingsPage.js';

export function SettingsDialog({
  open,
  onClose,
  user,
  onEscapeRef,
}: {
  open: boolean;
  onClose: () => void;
  user: User;
  onEscapeRef?: MutableRefObject<(() => void) | null>;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const escapeHandlerRef = useRef<((target: EventTarget | null) => boolean) | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handleEscape = useCallback((target: EventTarget | null) => {
    const handled = escapeHandlerRef.current?.(target) ?? false;
    if (!handled) {
      onCloseRef.current();
    }
  }, []);

  useEffect(() => {
    if (!onEscapeRef) {
      return;
    }
    onEscapeRef.current = () => {
      handleEscape(document.activeElement);
    };
    return () => {
      onEscapeRef.current = null;
    };
  }, [handleEscape, onEscapeRef]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (!open) {
      if (!dialog.open) {
        return;
      }
      // Close on the next frame. Closing during Escape's cancel event navigates Chrome to about:blank.
      const frame = window.requestAnimationFrame(() => {
        if (dialog.open) {
          dialog.close();
        }
      });
      return () => window.cancelAnimationFrame(frame);
    }

    const stopEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) {
        return;
      }
      if (event.target instanceof Element && event.target.closest('dialog') !== dialog) {
        return;
      }
      event.preventDefault();
    };
    dialog.addEventListener('keydown', stopEscape, true);

    const needsLightDismissFallback = !('closedBy' in HTMLDialogElement.prototype);
    let pressedOutside = false;
    const isBackdropPointer = (event: PointerEvent): boolean => {
      if (event.target !== dialog || dialog.querySelector('dialog[open]')) {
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
        onCloseRef.current();
      }
      pressedOutside = false;
    };
    if (needsLightDismissFallback) {
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
    }

    const timer = window.setTimeout(() => {
      if (!dialog.open) {
        dialog.showModal();
      }
    }, 0);

    return () => {
      dialog.removeEventListener('keydown', stopEscape, true);
      if (needsLightDismissFallback) {
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      }
      window.clearTimeout(timer);
    };
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="settings-dialog-title"
      {...({ closedby: 'any' } as Record<string, string>)}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) {
          return;
        }
        if (
          event.target instanceof Element &&
          event.target.closest('dialog') !== dialogRef.current
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        handleEscape(event.target);
      }}
      onClose={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        event.currentTarget.returnValue = '';
        if (openRef.current) {
          onClose();
        }
      }}
      className="m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-2xl overflow-hidden rounded-2xl border border-slate-200 bg-slate-50 p-0 text-slate-900 shadow-xl open:flex open:flex-col"
    >
      {open ? (
        <SettingsPage user={user} embedded onClose={onClose} escapeHandlerRef={escapeHandlerRef} />
      ) : null}
    </dialog>
  );
}
