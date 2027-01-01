import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import type { User } from '@agent-kanban/shared';
import { useModalDialog } from '../hooks/useModalDialog.js';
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
  const escapeHandlerRef = useRef<((target: EventTarget | null) => boolean) | null>(null);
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

  const { dialogProps } = useModalDialog({
    open,
    onClose,
    deferOpen: true,
    closeOnNextFrame: true,
    preventChromeEscape: true,
    lightDismiss: true,
    guardNestedDialogs: true,
    resetReturnValue: true,
    onEscape: handleEscape,
  });

  return (
    <dialog
      {...dialogProps}
      aria-labelledby="settings-dialog-title"
      className="m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-2xl overflow-hidden rounded-2xl border border-slate-200 bg-slate-50 p-0 text-slate-900 shadow-xl open:flex open:flex-col"
    >
      {open ? (
        <SettingsPage user={user} embedded onClose={onClose} escapeHandlerRef={escapeHandlerRef} />
      ) : null}
    </dialog>
  );
}
