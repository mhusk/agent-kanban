import { useEffect, useRef } from 'react';
import { SHORTCUT_DEFINITIONS } from '../lib/shortcuts.js';

export function ShortcutsCheatsheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="shortcuts-cheatsheet-title"
      onClose={onClose}
      className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-xl"
    >
      <div className="p-5">
        <div className="flex items-center justify-between gap-3">
          <h2 id="shortcuts-cheatsheet-title" className="text-lg font-semibold">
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
        <ul className="mt-4 space-y-2">
          {SHORTCUT_DEFINITIONS.map((shortcut) => (
            <li key={shortcut.id} className="flex items-baseline justify-between gap-3 text-sm">
              <span className="text-slate-800">{shortcut.label}</span>
              <kbd className="shrink-0 rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs text-slate-700">
                {shortcut.keys}
              </kbd>
            </li>
          ))}
        </ul>
      </div>
    </dialog>
  );
}
