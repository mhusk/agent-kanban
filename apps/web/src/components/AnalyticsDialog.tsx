import { useEffect, useRef } from 'react';
import { AnalyticsPage } from '../pages/AnalyticsPage.js';

export function AnalyticsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (!open) {
      if (!dialog.open) {
        return;
      }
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
      event.preventDefault();
    };
    dialog.addEventListener('keydown', stopEscape, true);
    const timer = window.setTimeout(() => {
      if (!dialog.open) {
        dialog.showModal();
      }
    }, 0);
    return () => {
      dialog.removeEventListener('keydown', stopEscape, true);
      window.clearTimeout(timer);
    };
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="analytics-dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.metaKey || event.ctrlKey || event.altKey) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClose={onClose}
      className="m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-4xl overflow-y-auto rounded-2xl border border-slate-200 bg-slate-50 p-0 text-slate-900 shadow-xl"
    >
      {open ? (
        <div className="p-5">
          <AnalyticsPage embedded onClose={onClose} />
        </div>
      ) : null}
    </dialog>
  );
}
