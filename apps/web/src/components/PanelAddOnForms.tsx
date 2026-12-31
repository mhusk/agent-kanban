import { useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import {
  computeCardAttention,
  isCardDeferred,
  type Card,
  type NextActionReason,
  type UpdateCardInput,
} from '@agent-kanban/shared';
import { cardLinkUrl } from '../lib/cardLink.js';
import { CardLinkMark } from './CardLinkMark.js';
import {
  MONTHLY_WEEKDAY_ORDINALS,
  WEEKDAY_OPTIONS,
  describeRecurrence,
  formStateToRecurrence,
  recurrenceToFormState,
  recurrencesEqual,
  type MonthlyWeekdayOrdinal,
  type RecurrenceFormState,
  type RecurrenceMode,
} from '../lib/recurrenceUi.js';
import { snoozeIsoFromLocalInput } from '../lib/quickEdit.js';
import {
  NEXT_ACTION_REASON_LABELS,
  buildNextActionPresets,
  buildSnoozePresets,
  formatNextActionLabel,
  formatScheduleInstant,
  formatSnoozeUntil,
} from '../lib/scheduleUi.js';

export type FieldPatch = Omit<UpdateCardInput, 'ifUpdatedAt' | 'note'>;

const REPEAT_MODES: ReadonlyArray<{ id: RecurrenceMode; label: string }> = [
  { id: 'none', label: 'Does not repeat' },
  { id: 'daily', label: 'Every day' },
  { id: 'weekly', label: 'Every week' },
  { id: 'monthly', label: 'Every month' },
  { id: 'monthly_nth_weekday', label: 'Monthly on weekday' },
];

function ChoiceButton({
  label,
  disabled,
  onClick,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-left text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-60"
    >
      {label}
    </button>
  );
}

export function ChecklistForm({
  disabled,
  onCreate,
}: {
  disabled: boolean;
  onCreate: (title: string) => Promise<void>;
}) {
  const [title, setTitle] = useState('');
  const [saving, setSaving] = useState(false);

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        const trimmed = title.trim();
        if (!trimmed || saving) {
          return;
        }
        setSaving(true);
        void onCreate(trimmed)
          .then(() => setTitle(''))
          .catch(() => undefined)
          .finally(() => setSaving(false));
      }}
      className="space-y-2"
    >
      <label htmlFor="panel-checklist-title" className="block text-xs font-semibold text-slate-700">
        Checklist title
      </label>
      <input
        id="panel-checklist-title"
        aria-label="Checklist title"
        value={title}
        disabled={disabled || saving}
        onChange={(event) => setTitle(event.target.value)}
        className="h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
      />
      <button
        type="submit"
        disabled={disabled || saving || title.trim().length === 0}
        className="h-8 rounded-lg bg-slate-900 px-2.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
      >
        {saving ? 'Adding…' : 'Add checklist'}
      </button>
    </form>
  );
}

function AttachmentLinkRow({
  link,
  disabled,
  onDelete,
  onRename,
}: {
  link: Card['links'][number];
  disabled: boolean;
  onDelete: (linkId: string) => Promise<void>;
  onRename: (linkId: string, label: string | null) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const cancelRef = useRef(false);
  const display = link.label ?? link.url;

  const commit = () => {
    if (cancelRef.current) {
      cancelRef.current = false;
      return;
    }
    const next = draft.trim();
    setEditing(false);
    if (next === (link.label ?? '')) {
      return;
    }
    void onRename(link.id, next.length > 0 ? next : null);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelRef.current = true;
      setEditing(false);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      event.currentTarget.blur();
    }
  };

  if (editing) {
    return (
      <li className="flex items-center gap-1" data-link-title="editing">
        <CardLinkMark url={link.url} />
        <input
          aria-label={`Link title for ${display}`}
          value={draft}
          maxLength={200}
          autoFocus
          placeholder="Link title"
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          onBlur={commit}
          className="h-7 min-w-0 flex-1 rounded-md border border-slate-300 bg-white px-1.5 text-xs text-slate-900"
        />
      </li>
    );
  }

  return (
    <li className="flex items-center gap-1">
      <a
        href={link.url}
        target="_blank"
        rel="noopener noreferrer"
        className="flex min-w-0 flex-1 items-center gap-1.5 text-xs font-medium text-sky-700 underline"
      >
        <CardLinkMark url={link.url} />
        <span className="truncate">{display}</span>
      </a>
      <button
        type="button"
        aria-label={`Rename link ${display}`}
        disabled={disabled}
        onClick={() => {
          cancelRef.current = false;
          setDraft(link.label ?? '');
          setEditing(true);
        }}
        className="h-7 shrink-0 rounded-md px-1.5 text-xs text-slate-600 hover:bg-slate-100 disabled:opacity-60"
      >
        Rename
      </button>
      <button
        type="button"
        aria-label={`Remove link ${display}`}
        disabled={disabled}
        onClick={() => {
          void onDelete(link.id);
        }}
        className="h-7 shrink-0 rounded-md px-1.5 text-xs text-slate-600 hover:bg-slate-100 hover:text-rose-700 disabled:opacity-60"
      >
        Remove
      </button>
    </li>
  );
}

export function AttachmentForm({
  card,
  files,
  disabled,
  onAddLink,
  onDeleteLink,
  onRenameLink,
  onUpload,
}: {
  card: Card;
  files: readonly { id: string; fileName: string }[];
  disabled: boolean;
  onAddLink: (url: string, label: string) => Promise<void>;
  onDeleteLink: (linkId: string) => Promise<void>;
  onRenameLink: (linkId: string, label: string | null) => Promise<void>;
  onUpload: (file: File) => Promise<void>;
}) {
  const [url, setUrl] = useState('');
  const [label, setLabel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const onFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || saving) {
      return;
    }
    setSaving(true);
    setStatus('Uploading…');
    void onUpload(file)
      .then(() => setStatus('Uploaded.'))
      .catch(() => setStatus(null))
      .finally(() => setSaving(false));
  };

  return (
    <div className="space-y-3">
      {card.links.length > 0 || files.length > 0 ? (
        <ul className="space-y-1">
          {card.links.map((link) => (
            <AttachmentLinkRow
              key={link.id}
              link={link}
              disabled={disabled || saving}
              onDelete={onDeleteLink}
              onRename={onRenameLink}
            />
          ))}
          {files.map((file) => (
            <li key={file.id} className="truncate text-xs text-slate-700">
              {file.fileName}
            </li>
          ))}
        </ul>
      ) : null}
      <div>
        <p className="text-xs font-semibold text-slate-700">Photo or PDF</p>
        <input
          id="panel-attachment"
          type="file"
          accept="image/*,application/pdf"
          disabled={disabled || saving}
          onChange={onFile}
          className="visually-hidden"
        />
        <label
          htmlFor="panel-attachment"
          className={[
            'mt-1 inline-flex h-8 cursor-pointer items-center rounded-lg border border-slate-300 bg-white px-2.5 text-xs font-semibold text-slate-800 hover:border-slate-400 hover:bg-slate-100',
            disabled || saving ? 'pointer-events-none opacity-60' : '',
          ].join(' ')}
        >
          {saving ? 'Uploading…' : 'Choose a file'}
        </label>
        {status ? <p className="mt-1 text-xs text-slate-500">{status}</p> : null}
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const next = cardLinkUrl(url);
          if (!next) {
            setError('Use an http or https link.');
            return;
          }
          setError(null);
          setSaving(true);
          void onAddLink(next, label.trim())
            .then(() => {
              setUrl('');
              setLabel('');
            })
            .catch(() => undefined)
            .finally(() => setSaving(false));
        }}
        className="space-y-2"
      >
        <label htmlFor="panel-link-url" className="block text-xs font-semibold text-slate-700">
          Link
        </label>
        <input
          id="panel-link-url"
          aria-label="Link URL"
          type="url"
          value={url}
          disabled={disabled || saving}
          placeholder="https://example.test/…"
          onChange={(event) => {
            setUrl(event.target.value);
            setError(null);
          }}
          className="h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
        />
        <input
          aria-label="Link label"
          value={label}
          disabled={disabled || saving}
          placeholder="Optional label"
          onChange={(event) => setLabel(event.target.value)}
          className="h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
        />
        {error ? (
          <p role="alert" className="text-xs text-rose-700">
            {error}
          </p>
        ) : null}
        <button
          type="submit"
          disabled={disabled || saving || url.trim().length === 0}
          className="h-8 rounded-lg bg-slate-900 px-2.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
        >
          {saving ? 'Adding…' : 'Add link'}
        </button>
        <p className="text-xs text-slate-500">Paste a copied link onto the card to add it.</p>
      </form>
    </div>
  );
}

export function RepeatForm({
  card,
  disabled,
  onPatch,
}: {
  card: Card;
  disabled: boolean;
  onPatch: (patch: FieldPatch) => Promise<void>;
}) {
  const form = recurrenceToFormState(card.recurrence);
  const cadence = card.recurrence ? describeRecurrence(card.recurrence) : null;
  const modes =
    form.mode === 'interval_after_completion' || form.mode === 'cron'
      ? [...REPEAT_MODES, { id: form.mode, label: describeRecurrence(card.recurrence) }]
      : REPEAT_MODES;

  const save = (next: RecurrenceFormState) => {
    const recurrence = formStateToRecurrence(next);
    if (recurrencesEqual(recurrence, card.recurrence)) {
      return;
    }
    void onPatch({ recurrence });
  };

  return (
    <div className="space-y-2">
      {cadence ? <p className="text-xs text-slate-600">{cadence}</p> : null}
      <select
        id="panel-repeat"
        aria-label="Repeat"
        value={form.mode}
        disabled={disabled}
        onChange={(event) => {
          const mode = event.target.value as RecurrenceMode;
          save({ ...form, mode });
        }}
        className="h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
      >
        {modes.map((mode) => (
          <option key={mode.id} value={mode.id}>
            {mode.label}
          </option>
        ))}
      </select>
      {form.mode === 'weekly' ? (
        <div role="group" aria-label="Repeat on weekdays" className="flex flex-wrap gap-1">
          {WEEKDAY_OPTIONS.map((day) => {
            const selected = form.weekdays.includes(day.value);
            return (
              <button
                key={day.value}
                type="button"
                aria-pressed={selected}
                aria-label={day.fullLabel}
                disabled={disabled}
                onClick={() => {
                  const weekdays = selected
                    ? form.weekdays.filter((value) => value !== day.value)
                    : [...form.weekdays, day.value];
                  save({ ...form, weekdays });
                }}
                className={[
                  'h-7 rounded-md px-1.5 text-xs font-semibold disabled:opacity-60',
                  selected
                    ? 'bg-slate-900 text-white'
                    : 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-100',
                ].join(' ')}
              >
                {day.shortLabel}
              </button>
            );
          })}
        </div>
      ) : null}
      {form.mode === 'monthly' ? (
        <label htmlFor="panel-repeat-day" className="block text-xs font-semibold text-slate-700">
          Day of month
          <input
            id="panel-repeat-day"
            type="number"
            min={1}
            max={31}
            value={form.dayOfMonth}
            disabled={disabled}
            onChange={(event) => {
              const dayOfMonth = Number(event.target.value);
              if (!Number.isFinite(dayOfMonth)) {
                return;
              }
              save({ ...form, dayOfMonth });
            }}
            className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
          />
        </label>
      ) : null}
      {form.mode === 'monthly_nth_weekday' ? (
        <div className="space-y-2">
          <label
            htmlFor="panel-repeat-ordinal"
            className="block text-xs font-semibold text-slate-700"
          >
            Week of month
            <select
              id="panel-repeat-ordinal"
              value={form.monthlyOrdinal}
              disabled={disabled}
              onChange={(event) => {
                const monthlyOrdinal = Number(event.target.value) as MonthlyWeekdayOrdinal;
                save({ ...form, monthlyOrdinal });
              }}
              className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
            >
              {MONTHLY_WEEKDAY_ORDINALS.map((ordinal) => (
                <option key={ordinal.value} value={ordinal.value}>
                  {ordinal.label}
                </option>
              ))}
            </select>
          </label>
          <label
            htmlFor="panel-repeat-weekday"
            className="block text-xs font-semibold text-slate-700"
          >
            Day of week
            <select
              id="panel-repeat-weekday"
              value={form.monthlyWeekday}
              disabled={disabled}
              onChange={(event) => {
                const monthlyWeekday = Number(event.target.value);
                save({ ...form, monthlyWeekday });
              }}
              className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
            >
              {WEEKDAY_OPTIONS.map((day) => (
                <option key={day.value} value={day.value}>
                  {day.fullLabel}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : null}
      {form.mode === 'daily' ||
      form.mode === 'weekly' ||
      form.mode === 'monthly' ||
      form.mode === 'monthly_nth_weekday' ? (
        <label htmlFor="panel-repeat-time" className="block text-xs font-semibold text-slate-700">
          At time
          <input
            id="panel-repeat-time"
            type="time"
            value={form.time}
            disabled={disabled}
            onChange={(event) => save({ ...form, time: event.target.value || '09:00' })}
            className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
          />
        </label>
      ) : null}
    </div>
  );
}

const PANEL_REASON_OPTIONS: ReadonlyArray<NextActionReason> = [
  'deferred',
  'waiting_on_person',
  'not_yet_actionable',
  'follow_up',
];

function effectivePanelReason(
  nextActionReason: NextActionReason | null,
  status: Card['status'],
): NextActionReason {
  if (nextActionReason === 'follow_up' && status !== 'blocked') {
    return 'deferred';
  }
  return nextActionReason ?? 'deferred';
}

export function NextActionForm({
  card,
  disabled,
  timeZone,
  onPatch,
}: {
  card: Card;
  disabled: boolean;
  timeZone: string;
  onPatch: (patch: FieldPatch) => Promise<void>;
}) {
  const { id: cardId, nextActionReason, status } = card;
  const [selectedReason, setSelectedReason] = useState<NextActionReason>(() =>
    effectivePanelReason(nextActionReason, status),
  );
  const [waitingPerson, setWaitingPerson] = useState(card.waitingOn?.person ?? '');
  const [waitingReason, setWaitingReason] = useState(card.waitingOn?.reason ?? '');
  const [waitingTouched, setWaitingTouched] = useState(false);

  useEffect(() => {
    void cardId;
    setSelectedReason(effectivePanelReason(nextActionReason, status));
  }, [cardId, nextActionReason, status]);

  useEffect(() => {
    setWaitingPerson(card.waitingOn?.person ?? '');
    setWaitingReason(card.waitingOn?.reason ?? '');
  }, [card.waitingOn]);

  const now = new Date();
  const presets = buildNextActionPresets(now);
  const activeAt = card.nextActionAt;
  const activeReason = card.nextActionReason;
  const deferred = activeAt !== null && activeReason === 'deferred' && isCardDeferred(card, now);
  const resurfaced = computeCardAttention(card, { now, timeZone }).state === 'resurfaced';

  const statusLine =
    activeAt === null
      ? null
      : deferred
        ? `Snoozed until ${formatSnoozeUntil(activeAt, timeZone)}`
        : formatNextActionLabel(activeAt, activeReason, timeZone, now);

  const reasonToUse =
    selectedReason === 'follow_up' && card.status !== 'blocked' ? 'deferred' : selectedReason;

  const commitWaiting = () => {
    setWaitingTouched(true);
    const nextPerson = waitingPerson.trim();
    const nextReason = waitingReason.trim();
    const currentPerson = card.waitingOn?.person ?? '';
    const currentReason = card.waitingOn?.reason ?? '';
    if (nextPerson === currentPerson && nextReason === currentReason) {
      return;
    }
    if (nextPerson.length === 0) {
      void onPatch({ waitingOn: null });
      return;
    }
    void onPatch({
      waitingOn: {
        person: nextPerson,
        reason: nextReason.length > 0 ? nextReason : null,
      },
    });
  };

  const showWarning =
    (waitingTouched || Boolean(card.waitingOn)) &&
    waitingPerson.trim().length > 0 &&
    !card.nextActionAt &&
    !card.archived &&
    card.status !== 'done';

  return (
    <div className="space-y-3">
      {statusLine ? (
        <p
          className={[
            'rounded-md px-2 py-1 text-xs font-semibold',
            resurfaced ? 'bg-amber-100 text-amber-950' : 'bg-slate-100 text-slate-700',
          ].join(' ')}
        >
          {resurfaced ? `Due for review · ${statusLine}` : statusLine}
        </p>
      ) : null}

      <fieldset className="space-y-1">
        <legend className="text-xs font-semibold text-slate-700">Reason</legend>
        {PANEL_REASON_OPTIONS.map((reason) => {
          const disabledFollowUp = reason === 'follow_up' && card.status !== 'blocked';
          return (
            <label
              key={reason}
              className={[
                'flex h-7 items-center gap-2 rounded-md px-1 text-xs',
                disabledFollowUp
                  ? 'cursor-not-allowed text-slate-400'
                  : 'cursor-pointer text-slate-800',
              ].join(' ')}
            >
              <input
                type="radio"
                name="panel-next-action-reason"
                value={reason}
                checked={selectedReason === reason}
                disabled={disabled || disabledFollowUp}
                aria-describedby={disabledFollowUp ? 'panel-follow-up-note' : undefined}
                onChange={() => setSelectedReason(reason)}
                className="h-3.5 w-3.5 border-slate-300 text-slate-900"
              />
              <span>{NEXT_ACTION_REASON_LABELS[reason]}</span>
            </label>
          );
        })}
        {card.status !== 'blocked' ? (
          <p id="panel-follow-up-note" className="text-xs text-slate-500">
            Follow up is available when blocked.
          </p>
        ) : null}
      </fieldset>

      <div className="space-y-1.5">
        {presets.map((preset) => (
          <ChoiceButton
            key={preset.id}
            label={preset.label}
            disabled={disabled}
            onClick={() => {
              void onPatch({ nextActionAt: preset.nextActionAt, nextActionReason: reasonToUse });
            }}
          />
        ))}
      </div>

      <label htmlFor="panel-next-action" className="block text-xs font-semibold text-slate-700">
        Custom
        <input
          id="panel-next-action"
          aria-label="Next action until"
          type="datetime-local"
          disabled={disabled}
          onChange={(event) => {
            const nextActionAt = snoozeIsoFromLocalInput(event.target.value);
            if (nextActionAt) {
              void onPatch({ nextActionAt, nextActionReason: reasonToUse });
            }
          }}
          className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
        />
      </label>

      {activeAt ? (
        <ChoiceButton
          label={deferred ? 'Wake now' : 'Clear'}
          disabled={disabled}
          onClick={() => {
            void onPatch({ nextActionAt: null, nextActionReason: null });
          }}
        />
      ) : null}

      <fieldset className="space-y-2 border-t border-slate-200 pt-2">
        <legend className="text-xs font-semibold text-slate-700">Waiting on</legend>
        <div>
          <label
            htmlFor="panel-waiting-on-person"
            className="block text-xs font-medium text-slate-700"
          >
            Person
          </label>
          <input
            id="panel-waiting-on-person"
            type="text"
            maxLength={120}
            value={waitingPerson}
            disabled={disabled}
            placeholder="Who (e.g. Clinic, vendor)"
            aria-describedby={showWarning ? 'panel-waiting-on-warning' : undefined}
            onChange={(event) => setWaitingPerson(event.target.value)}
            onBlur={commitWaiting}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) {
                return;
              }
              event.preventDefault();
              commitWaiting();
            }}
            className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
          />
        </div>
        <div>
          <label
            htmlFor="panel-waiting-on-reason"
            className="block text-xs font-medium text-slate-700"
          >
            Reason (optional)
          </label>
          <input
            id="panel-waiting-on-reason"
            type="text"
            maxLength={200}
            value={waitingReason}
            disabled={disabled}
            placeholder="What you are waiting for"
            onChange={(event) => setWaitingReason(event.target.value)}
            onBlur={commitWaiting}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) {
                return;
              }
              event.preventDefault();
              commitWaiting();
            }}
            className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
          />
        </div>
        {card.waitingOn?.since ? (
          <p className="text-xs text-slate-500">
            Waiting since {formatScheduleInstant(card.waitingOn.since, timeZone, false)}
          </p>
        ) : null}
        {card.waitingOn ? (
          <ChoiceButton
            label="Clear waiting on"
            disabled={disabled}
            onClick={() => {
              setWaitingPerson('');
              setWaitingReason('');
              setWaitingTouched(false);
              void onPatch({ waitingOn: null });
            }}
          />
        ) : null}
        {showWarning ? (
          <div
            id="panel-waiting-on-warning"
            role="status"
            aria-live="polite"
            className="space-y-1.5 rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs text-amber-950"
          >
            <p>No resurface date set. Pick a quick check-back time if you want a reminder.</p>
            <div className="flex flex-wrap gap-1">
              {presets
                .filter(
                  (preset) =>
                    preset.id === 'two' || preset.id === 'three' || preset.id === 'monday',
                )
                .map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      void onPatch({
                        nextActionAt: preset.nextActionAt,
                        nextActionReason: 'waiting_on_person',
                      });
                    }}
                    className="h-7 rounded-md border border-amber-300 bg-white px-2 text-xs font-semibold text-amber-950 hover:bg-amber-100 disabled:opacity-60"
                  >
                    {preset.label}
                  </button>
                ))}
            </div>
          </div>
        ) : null}
      </fieldset>
    </div>
  );
}

export function SnoozeForm({
  card,
  disabled,
  timeZone,
  onPatch,
}: {
  card: Card;
  disabled: boolean;
  timeZone: string;
  onPatch: (patch: FieldPatch) => Promise<void>;
}) {
  const now = new Date();
  const presets = buildSnoozePresets(now);
  const deferIso = card.nextActionReason === 'deferred' ? card.nextActionAt : card.deferUntil;
  const snoozedUntil =
    deferIso !== null && isCardDeferred(card, now)
      ? `Snoozed until ${formatSnoozeUntil(deferIso, timeZone)}`
      : null;

  return (
    <div className="space-y-2">
      {snoozedUntil ? <p className="text-xs font-semibold text-slate-700">{snoozedUntil}</p> : null}
      {presets.map((preset) => (
        <ChoiceButton
          key={preset.id}
          label={preset.label}
          disabled={disabled}
          onClick={() => {
            void onPatch({ nextActionAt: preset.deferUntil, nextActionReason: 'deferred' });
          }}
        />
      ))}
      <label htmlFor="panel-snooze" className="block text-xs font-semibold text-slate-700">
        Custom
        <input
          id="panel-snooze"
          aria-label="Snooze until"
          type="datetime-local"
          disabled={disabled}
          onChange={(event) => {
            const nextActionAt = snoozeIsoFromLocalInput(event.target.value);
            if (nextActionAt) {
              void onPatch({ nextActionAt, nextActionReason: 'deferred' });
            }
          }}
          className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
        />
      </label>
      {deferIso ? (
        <ChoiceButton
          label="Wake now"
          disabled={disabled}
          onClick={() => {
            void onPatch({ nextActionAt: null, nextActionReason: null });
          }}
        />
      ) : null}
    </div>
  );
}

export function ActionsMenu({
  card,
  disabled,
  activityOpen,
  onArchive,
  onPin,
  onRescore,
  onToggleActivity,
}: {
  card: Card;
  disabled: boolean;
  activityOpen: boolean;
  onArchive: () => Promise<void>;
  onPin: () => Promise<void>;
  onRescore: () => Promise<void>;
  onToggleActivity: () => void;
}) {
  return (
    <div className="space-y-1">
      <ChoiceButton
        label={card.archived ? 'Unarchive' : 'Archive'}
        disabled={disabled}
        onClick={() => {
          void onArchive();
        }}
      />
      <ChoiceButton
        label={card.pinned ? 'Unpin' : 'Pin'}
        disabled={disabled}
        onClick={() => {
          void onPin();
        }}
      />
      <ChoiceButton
        label="Request AI Rescore"
        disabled={disabled}
        onClick={() => {
          void onRescore();
        }}
      />
      <button
        type="button"
        aria-pressed={activityOpen}
        disabled={disabled}
        onClick={onToggleActivity}
        className={[
          'h-8 w-full rounded-lg px-2 text-left text-xs font-medium disabled:opacity-60',
          activityOpen
            ? 'bg-slate-900 text-white'
            : 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-100',
        ].join(' ')}
      >
        Activity
      </button>
    </div>
  );
}
