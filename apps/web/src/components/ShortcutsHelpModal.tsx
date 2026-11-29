import { useEffect, useRef } from 'react';
import { SHORTCUT_DEFINITIONS, SHORTCUT_GROUPS } from '../lib/shortcuts.js';

export function ShortcutsHelpModal({ open, onClose }: { open: boolean; onClose: () => void }) {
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
      aria-labelledby="shortcuts-help-title"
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
      className="m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-xl"
    >
      <div className="p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 id="shortcuts-help-title" className="text-lg font-semibold">
            Keyboard shortcuts
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 rounded-xl border border-slate-200 px-3 text-sm font-medium text-slate-700 hover:bg-slate-100"
          >
            Close
          </button>
        </div>
        <div className="mt-4 space-y-5">
          {SHORTCUT_GROUPS.map((group) => (
            <section key={group} aria-labelledby={`shortcuts-group-${group}`}>
              <h3
                id={`shortcuts-group-${group}`}
                className="text-xs font-semibold tracking-wide text-slate-500 uppercase"
              >
                {group}
              </h3>
              <ul className="mt-2 space-y-2">
                {SHORTCUT_DEFINITIONS.filter((shortcut) => shortcut.group === group).map(
                  (shortcut) => (
                    <li
                      key={shortcut.id}
                      className="flex items-baseline justify-between gap-3 text-sm"
                    >
                      <span className="text-slate-800">{shortcut.label}</span>
                      <kbd className="shrink-0 rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-700">
                        {shortcut.keys}
                      </kbd>
                    </li>
                  ),
                )}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </dialog>
  );
}
