import { isCardDeferred, type Card } from '@agent-kanban/shared';
import { buildSnoozePresets } from '../../lib/scheduleUi.js';
import { formatDateTime } from './cardDetailUtils.js';

export function SnoozeSection({
  card,
  customSnooze,
  onCustomSnoozeChange,
  pending,
  onSnooze,
}: {
  card: Card;
  customSnooze: string;
  onCustomSnoozeChange: (value: string) => void;
  pending: boolean;
  onSnooze: (deferUntil: string | null) => void;
}) {
  const deferred = card.deferUntil !== null && isCardDeferred(card, new Date());
  const presets = buildSnoozePresets(new Date());

  const applyCustomSnooze = () => {
    const trimmed = customSnooze.trim();
    if (!trimmed) {
      return;
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      return;
    }
    onSnooze(parsed.toISOString());
  };

  return (
    <section
      aria-labelledby="snooze-heading"
      className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          id="snooze-heading"
          className="text-sm font-semibold tracking-wide text-slate-600 uppercase"
        >
          Snooze / Defer until
        </h2>
        {deferred && card.deferUntil ? (
          <span className="rounded-md bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900">
            Snoozed until {formatDateTime(card.deferUntil)}
          </span>
        ) : (
          <span className="text-xs text-slate-500">Showing on To-Do</span>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        {presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            disabled={pending}
            onClick={() => onSnooze(preset.deferUntil)}
            className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
          >
            {preset.label}
          </button>
        ))}
        {deferred ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => onSnooze(null)}
            className="min-h-11 rounded-xl bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            {pending ? 'Saving…' : 'Wake now'}
          </button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor="detail-snooze-until" className="block text-xs text-slate-600">
            Pick a date and time
          </label>
          <input
            id="detail-snooze-until"
            type="datetime-local"
            value={customSnooze}
            onChange={(event) => onCustomSnoozeChange(event.target.value)}
            className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
          />
        </div>
        <button
          type="button"
          disabled={pending || customSnooze.trim().length === 0}
          onClick={applyCustomSnooze}
          className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
        >
          Snooze
        </button>
      </div>
    </section>
  );
}
