import { useEffect, useRef } from 'react';
import { SchedulePage } from '../pages/SchedulePage.js';

export function ScheduleDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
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
      aria-labelledby="schedule-dialog-title"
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
      className="m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-xl overflow-y-auto rounded-2xl border border-slate-200 bg-slate-50 p-0 text-slate-900 shadow-xl"
    >
      {open ? (
        <>
          <div className="flex justify-end px-4 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="min-h-11 rounded-xl border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-100"
            >
              Close
            </button>
          </div>
          <div className="px-4 pb-5">
            <SchedulePage embedded />
          </div>
        </>
      ) : null}
    </dialog>
  );
}
