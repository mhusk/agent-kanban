import { useEffect, useState } from 'react';
import {
  computeCardAttention,
  isCardDeferred,
  type Card,
  type NextActionReason,
} from '@agent-kanban/shared';
import {
  NEXT_ACTION_REASON_LABELS,
  buildNextActionPresets,
  formatNextActionLabel,
  formatSnoozeUntil,
} from '../../lib/scheduleUi.js';

const REASON_OPTIONS: ReadonlyArray<NextActionReason> = [
  'deferred',
  'waiting_on_person',
  'not_yet_actionable',
  'follow_up',
];

function effectiveReason(
  nextActionReason: NextActionReason | null,
  status: Card['status'],
): NextActionReason {
  if (nextActionReason === 'follow_up' && status !== 'blocked') {
    return 'deferred';
  }
  return nextActionReason ?? 'deferred';
}

export function NextActionSection({
  card,
  customNextAction,
  onCustomNextActionChange,
  pending,
  onSetNextAction,
}: {
  card: Card;
  customNextAction: string;
  onCustomNextActionChange: (value: string) => void;
  pending: boolean;
  onSetNextAction: (nextActionAt: string | null, nextActionReason: NextActionReason | null) => void;
}) {
  const { id: cardId, nextActionReason, status } = card;
  const [selectedReason, setSelectedReason] = useState<NextActionReason>(() =>
    effectiveReason(nextActionReason, status),
  );
  const [customError, setCustomError] = useState<string | null>(null);

  useEffect(() => {
    void cardId;
    setSelectedReason(effectiveReason(nextActionReason, status));
  }, [cardId, nextActionReason, status]);

  const now = new Date();
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const presets = buildNextActionPresets(now);
  const activeAt = card.nextActionAt;
  const activeReason = card.nextActionReason;
  const deferred = activeAt !== null && activeReason === 'deferred' && isCardDeferred(card, now);
  const resurfaced = computeCardAttention(card, { now, timeZone }).state === 'resurfaced';

  const badgeLabel =
    activeAt === null
      ? null
      : deferred
        ? `Snoozed until ${formatSnoozeUntil(activeAt, timeZone)}`
        : formatNextActionLabel(activeAt, activeReason, timeZone, now);

  const badgeTone = resurfaced
    ? 'bg-amber-100 text-amber-950'
    : activeReason === 'follow_up'
      ? 'bg-sky-50 text-sky-800'
      : 'bg-amber-50 text-amber-900';

  const applyCustomNextAction = () => {
    const trimmed = customNextAction.trim();
    if (!trimmed) {
      return;
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) {
      setCustomError('Enter a valid date and time.');
      return;
    }
    setCustomError(null);
    const reasonToUse =
      selectedReason === 'follow_up' && card.status !== 'blocked' ? 'deferred' : selectedReason;
    onSetNextAction(parsed.toISOString(), reasonToUse);
  };

  return (
    <section
      aria-labelledby="next-action-heading"
      className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          id="next-action-heading"
          className="text-sm font-semibold tracking-wide text-slate-600 uppercase"
        >
          Next action / Resurface
        </h2>
        {badgeLabel ? (
          <span className={`rounded-md px-2 py-0.5 text-xs font-medium ${badgeTone}`}>
            {resurfaced ? `Due for review · ${badgeLabel}` : badgeLabel}
          </span>
        ) : (
          <span className="text-xs text-slate-500">Showing on To-Do</span>
        )}
      </div>

      <fieldset className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3">
        <legend className="px-1 text-xs font-semibold text-slate-700">Reason</legend>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {REASON_OPTIONS.map((reason) => {
            const disabledFollowUp = reason === 'follow_up' && card.status !== 'blocked';
            return (
              <label
                key={reason}
                className={[
                  'flex min-h-10 items-center gap-2 rounded-lg border px-2.5 text-xs font-medium',
                  selectedReason === reason
                    ? 'border-slate-900 bg-white text-slate-900'
                    : 'border-slate-200 bg-white text-slate-700',
                  disabledFollowUp ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                ].join(' ')}
              >
                <input
                  type="radio"
                  name="detail-next-action-reason"
                  value={reason}
                  checked={selectedReason === reason}
                  disabled={pending || disabledFollowUp}
                  aria-describedby={
                    reason === 'follow_up' && card.status !== 'blocked'
                      ? 'detail-follow-up-note'
                      : undefined
                  }
                  onChange={() => setSelectedReason(reason)}
                  className="h-4 w-4 border-slate-300 text-slate-900"
                />
                <span>{NEXT_ACTION_REASON_LABELS[reason]}</span>
              </label>
            );
          })}
        </div>
        {card.status !== 'blocked' ? (
          <p id="detail-follow-up-note" className="text-xs text-slate-500">
            Follow up is available when a card is blocked.
          </p>
        ) : null}
      </fieldset>

      <div className="flex flex-wrap gap-2">
        {presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            disabled={pending}
            onClick={() => {
              setCustomError(null);
              const reasonToUse =
                selectedReason === 'follow_up' && card.status !== 'blocked'
                  ? 'deferred'
                  : selectedReason;
              onSetNextAction(preset.nextActionAt, reasonToUse);
            }}
            className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
          >
            {preset.label}
          </button>
        ))}
        {activeAt !== null ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              setCustomError(null);
              onSetNextAction(null, null);
            }}
            className="min-h-11 rounded-xl bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            {pending ? 'Saving…' : deferred ? 'Wake now' : 'Clear'}
          </button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1">
          <label htmlFor="detail-next-action-at" className="block text-xs text-slate-600">
            Pick a date and time
          </label>
          <input
            id="detail-next-action-at"
            type="datetime-local"
            value={customNextAction}
            aria-invalid={customError !== null ? true : undefined}
            aria-describedby={customError !== null ? 'detail-next-action-error' : undefined}
            onChange={(event) => {
              onCustomNextActionChange(event.target.value);
              setCustomError(null);
            }}
            className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
          />
          {customError ? (
            <p id="detail-next-action-error" role="alert" className="mt-1 text-xs text-rose-700">
              {customError}
            </p>
          ) : null}
        </div>
        <button
          type="button"
          disabled={pending || customNextAction.trim().length === 0}
          onClick={applyCustomNextAction}
          className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
        >
          {selectedReason === 'deferred' ? 'Snooze' : 'Set next action'}
        </button>
      </div>
    </section>
  );
}
