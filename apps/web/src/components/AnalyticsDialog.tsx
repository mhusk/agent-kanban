import { AnalyticsPage } from '../pages/AnalyticsPage.js';
import { ModalDialog } from './ModalDialog.js';

export function AnalyticsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      aria-labelledby="analytics-dialog-title"
      className="m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-4xl overflow-y-auto rounded-2xl border border-slate-200 bg-slate-50 p-0 text-slate-900 shadow-xl"
    >
      {open ? (
        <div className="p-5">
          <AnalyticsPage embedded onClose={onClose} />
        </div>
      ) : null}
    </ModalDialog>
  );
}
