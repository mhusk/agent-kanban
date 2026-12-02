import { useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { isCardDeferred, type Card, type UpdateCardInput } from '@agent-kanban/shared';
import { cardLinkUrl } from '../lib/cardLink.js';
import { CardLinkMark } from './CardLinkMark.js';
import {
  WEEKDAY_OPTIONS,
  describeRecurrence,
  formStateToRecurrence,
  recurrenceToFormState,
  recurrencesEqual,
  type RecurrenceFormState,
  type RecurrenceMode,
} from '../lib/recurrenceUi.js';
import { snoozeIsoFromLocalInput } from '../lib/quickEdit.js';
import { buildFollowUpPresets, buildSnoozePresets, formatSnoozeUntil } from '../lib/scheduleUi.js';

export type FieldPatch = Omit<UpdateCardInput, 'ifUpdatedAt' | 'note'>;

const REPEAT_MODES: ReadonlyArray<{ id: RecurrenceMode; label: string }> = [
  { id: 'none', label: 'Does not repeat' },
  { id: 'daily', label: 'Every day' },
  { id: 'weekly', label: 'Every week' },
  { id: 'monthly', label: 'Every month' },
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
      <label htmlFor="panel-repeat" className="block text-xs font-semibold text-slate-700">
        Repeat
      </label>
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
      {form.mode === 'daily' || form.mode === 'weekly' || form.mode === 'monthly' ? (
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
  const snoozedUntil =
    card.deferUntil !== null && isCardDeferred(card, now)
      ? `Snoozed until ${formatSnoozeUntil(card.deferUntil, timeZone)}`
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
            void onPatch({ deferUntil: preset.deferUntil });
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
            const deferUntil = snoozeIsoFromLocalInput(event.target.value);
            if (deferUntil) {
              void onPatch({ deferUntil });
            }
          }}
          className="mt-1 h-8 w-full rounded-lg border border-slate-300 bg-white px-2 text-xs text-slate-900"
        />
      </label>
      {card.deferUntil ? (
        <ChoiceButton
          label="Wake now"
          disabled={disabled}
          onClick={() => {
            void onPatch({ deferUntil: null });
          }}
        />
      ) : null}
    </div>
  );
}

export function FollowUpForm({
  card,
  disabled,
  onPatch,
}: {
  card: Card;
  disabled: boolean;
  onPatch: (patch: FieldPatch) => Promise<void>;
}) {
  const presets = buildFollowUpPresets(new Date());

  return (
    <div className="space-y-2">
      {presets.map((preset) => (
        <ChoiceButton
          key={preset.id}
          label={preset.label}
          disabled={disabled}
          onClick={() => {
            void onPatch({ followUpAt: preset.followUpAt });
          }}
        />
      ))}
      {card.followUpAt ? (
        <ChoiceButton
          label="Clear"
          disabled={disabled}
          onClick={() => {
            void onPatch({ followUpAt: null });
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
