import type { Card } from '@agent-kanban/shared';
import { buildFollowUpPresets } from '../../lib/scheduleUi.js';
import { formatDateTime } from './cardDetailUtils.js';

export function FollowUpSection({
  card,
  customFollowUp,
  onCustomFollowUpChange,
  pending,
  onFollowUp,
}: {
  card: Card;
  customFollowUp: string;
  onCustomFollowUpChange: (value: string) => void;
  pending: boolean;
  onFollowUp: (followUpAt: string | null) => void;
}) {
  const presets = buildFollowUpPresets(new Date());

  const applyCustomFollowUp = () => {
    const trimmed = customFollowUp.trim();
    if (!trimmed) {
      return;
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      return;
    }
    onFollowUp(parsed.toISOString());
  };

  return (
    <section
      aria-labelledby="follow-up-heading"
      className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          id="follow-up-heading"
          className="text-sm font-semibold tracking-wide text-slate-600 uppercase"
        >
          Follow-up
        </h2>
        {card.followUpAt ? (
          <span className="rounded-md bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-800">
            Follow up {formatDateTime(card.followUpAt)}
          </span>
        ) : (
          <span className="text-xs text-slate-500">No follow-up scheduled</span>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        {presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            disabled={pending}
            onClick={() => onFollowUp(preset.followUpAt)}
            className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
          >
            {preset.label}
          </button>
        ))}
        {card.followUpAt ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => onFollowUp(null)}
            className="min-h-11 rounded-xl bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            {pending ? 'Saving…' : 'Clear'}
          </button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor="detail-follow-up-at" className="block text-xs text-slate-600">
            Pick a date and time
          </label>
          <input
            id="detail-follow-up-at"
            type="datetime-local"
            value={customFollowUp}
            onChange={(event) => onCustomFollowUpChange(event.target.value)}
            className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
          />
        </div>
        <button
          type="button"
          disabled={pending || customFollowUp.trim().length === 0}
          onClick={applyCustomFollowUp}
          className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
        >
          Set follow-up
        </button>
      </div>
    </section>
  );
}
