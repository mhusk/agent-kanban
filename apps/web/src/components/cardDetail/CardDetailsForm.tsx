import { useEffect, useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Card, RecurrenceUnit, User } from '@agent-kanban/shared';
import { updateCard } from '../../lib/api.js';
import { useAppAuth } from '../../lib/auth.js';
import {
  MONTHLY_WEEKDAY_ORDINALS,
  WEEKDAY_OPTIONS,
  createDefaultRecurrenceFormState,
  describeRecurrence,
  describeSmartLeadDays,
  formStateToRecurrence,
  parseLeadDaysInput,
  recurrenceToFormState,
  recurrencesEqual,
  type MonthlyWeekdayOrdinal,
  type RecurrenceFormState,
  type RecurrenceMode,
} from '../../lib/recurrenceUi.js';
import { buildNextActionPresets } from '../../lib/scheduleUi.js';
import { normalizeTagList } from '../../lib/tagPicker.js';
import { Select } from '../Select.js';
import { TagPicker } from '../TagPicker.js';
import { formatDateTime, fromDueInputValue, toDueInputValue } from './cardDetailUtils.js';

export function CardDetailsForm({
  card,
  users,
  onEditMessage,
  onError,
  onClearError,
  invalidateCardData,
  onSetCheckBack,
}: {
  card: Card;
  users: readonly User[];
  onEditMessage: (message: string | null) => void;
  onError: (err: unknown) => void;
  onClearError: () => void;
  invalidateCardData: () => Promise<void>;
  onSetCheckBack?: (nextActionAt: string) => void;
}) {
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const cardId = card.id;

  // Editable form state synced from loaded card
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [assignedUserIds, setAssignedUserIds] = useState<string[]>([]);
  const [awareUserIds, setAwareUserIds] = useState<string[]>([]);
  const [dueInput, setDueInput] = useState('');
  const [dueFirm, setDueFirm] = useState(false);
  const [dueHasTime, setDueHasTime] = useState(false);
  const [waitingPerson, setWaitingPerson] = useState('');
  const [waitingReason, setWaitingReason] = useState('');
  const [waitingPersonTouched, setWaitingPersonTouched] = useState(false);
  const [showMissingNextActionWarning, setShowMissingNextActionWarning] = useState(false);
  const [recurrenceForm, setRecurrenceForm] = useState<RecurrenceFormState>(() =>
    createDefaultRecurrenceFormState(new Date().getDay()),
  );

  useEffect(() => {
    if (!card) {
      return;
    }
    setTitle(card.title);
    setDescription(card.description);
    setTags(normalizeTagList(card.tags));
    setAssignedUserIds(card.assignedUserIds);
    setAwareUserIds(card.awareUserIds);
    setDueHasTime(card.dueHasTime);
    setDueFirm(card.dueFirm);
    setDueInput(toDueInputValue(card.due, card.dueHasTime));
    setWaitingPerson(card.waitingOn?.person ?? '');
    setWaitingReason(card.waitingOn?.reason ?? '');
    setWaitingPersonTouched(false);
    setShowMissingNextActionWarning(
      Boolean(card.waitingOn) && !card.nextActionAt && !card.archived && card.status !== 'done',
    );
    setRecurrenceForm(recurrenceToFormState(card.recurrence, new Date().getDay()));
  }, [card]);

  const saveCardMutation = useMutation({
    mutationFn: async () => {
      if (!card) {
        throw new Error('Card not loaded');
      }
      const trimmedTitle = title.trim();
      if (!trimmedTitle) {
        throw new Error('Title cannot be empty');
      }

      const due = fromDueInputValue(dueInput, dueHasTime);
      const trimmedPerson = waitingPerson.trim();
      const trimmedReason = waitingReason.trim();
      const waitingOn =
        trimmedPerson.length > 0
          ? {
              person: trimmedPerson,
              reason: trimmedReason.length > 0 ? trimmedReason : null,
            }
          : null;
      if (parseLeadDaysInput(recurrenceForm.leadDaysInput) === 'invalid') {
        throw new Error('Reappear days must be a whole number from 0 to 365');
      }
      const recurrence = formStateToRecurrence(recurrenceForm);

      return updateCard(getAccessToken, card.id, {
        title: trimmedTitle,
        description,
        tags,
        assignedUserIds,
        awareUserIds,
        due,
        dueFirm: due ? dueFirm : false,
        dueHasTime: due ? dueHasTime : false,
        waitingOn,
        recurrence,
        ifUpdatedAt: card.updatedAt,
      });
    },
    onSuccess: (updatedCard) => {
      queryClient.setQueryData(['card', cardId], updatedCard);
      onClearError();
      setShowMissingNextActionWarning(
        Boolean(updatedCard.waitingOn) &&
          !updatedCard.nextActionAt &&
          !updatedCard.archived &&
          updatedCard.status !== 'done',
      );
      onEditMessage('Changes saved.');
      void invalidateCardData();
    },
    onError,
  });

  const toggleUserMembership = (list: string[], userId: string): string[] =>
    list.includes(userId) ? list.filter((id) => id !== userId) : [...list, userId];

  const handleSaveCard = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    onEditMessage(null);
    saveCardMutation.mutate();
  };

  const handleToggleDueHasTime = (nextHasTime: boolean) => {
    setDueHasTime(nextHasTime);
    if (!dueInput) {
      return;
    }
    if (nextHasTime && dueInput.length === 10) {
      setDueInput(`${dueInput}T09:00`);
    } else if (!nextHasTime && dueInput.length >= 10) {
      setDueInput(dueInput.slice(0, 10));
    }
  };

  // Editable details
  return (
    <form
      onSubmit={handleSaveCard}
      className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs"
    >
      <h2 className="text-sm font-semibold tracking-wide text-slate-600 uppercase">Details</h2>

      <div>
        <label htmlFor="detail-title" className="block text-xs font-semibold text-slate-700">
          Title
        </label>
        <input
          id="detail-title"
          type="text"
          required
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm text-slate-900"
        />
      </div>

      <div>
        <label htmlFor="detail-description" className="block text-xs font-semibold text-slate-700">
          Description
        </label>
        <textarea
          id="detail-description"
          rows={4}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          className="mt-1 w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900"
        />
      </div>

      <TagPicker id="detail-tags" value={tags} onChange={setTags} />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <fieldset className="rounded-xl border border-slate-200 p-3">
          <legend className="px-1 text-xs font-semibold text-slate-700">Assigned to</legend>
          <div className="mt-1 space-y-1">
            {users.map((member) => (
              <label
                key={member.id}
                className="flex min-h-10 cursor-pointer items-center gap-2 text-xs text-slate-800"
              >
                <input
                  type="checkbox"
                  checked={assignedUserIds.includes(member.id)}
                  onChange={() =>
                    setAssignedUserIds((prev) => toggleUserMembership(prev, member.id))
                  }
                  className="h-4 w-4 rounded border-slate-300 text-sky-600"
                />
                <span>
                  {member.displayName} (@{member.handle})
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="rounded-xl border border-slate-200 p-3">
          <legend className="px-1 text-xs font-semibold text-slate-700">Aware viewers</legend>
          <div className="mt-1 space-y-1">
            {users.map((member) => (
              <label
                key={member.id}
                className="flex min-h-10 cursor-pointer items-center gap-2 text-xs text-slate-800"
              >
                <input
                  type="checkbox"
                  checked={awareUserIds.includes(member.id)}
                  onChange={() => setAwareUserIds((prev) => toggleUserMembership(prev, member.id))}
                  className="h-4 w-4 rounded border-slate-300 text-sky-600"
                />
                <span>
                  {member.displayName} (@{member.handle})
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      </div>

      <div className="space-y-2">
        <label htmlFor="detail-due" className="block text-xs font-semibold text-slate-700">
          Due date
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <input
            id="detail-due"
            type={dueHasTime ? 'datetime-local' : 'date'}
            value={dueInput}
            onChange={(event) => setDueInput(event.target.value)}
            className="min-h-11 min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 text-sm text-slate-900"
          />
          {dueInput ? (
            <button
              type="button"
              onClick={() => setDueInput('')}
              className="min-h-11 rounded-xl border border-slate-300 px-3 text-xs font-medium text-slate-700 hover:bg-slate-100"
            >
              Clear
            </button>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-4">
          <label className="inline-flex min-h-10 cursor-pointer items-center gap-2 text-xs font-medium text-slate-800">
            <input
              type="checkbox"
              checked={dueFirm}
              onChange={(event) => setDueFirm(event.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-sky-600"
            />
            Firm deadline
          </label>
          <label className="inline-flex min-h-10 cursor-pointer items-center gap-2 text-xs font-medium text-slate-800">
            <input
              type="checkbox"
              checked={dueHasTime}
              onChange={(event) => handleToggleDueHasTime(event.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-sky-600"
            />
            Include time
          </label>
        </div>
      </div>

      <fieldset className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
        <legend className="px-1 text-xs font-semibold text-slate-700">Waiting on</legend>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label
              htmlFor="detail-waiting-on-person"
              className="block text-xs font-semibold text-slate-700"
            >
              Person
            </label>
            <input
              id="detail-waiting-on-person"
              type="text"
              maxLength={120}
              placeholder="e.g. Clinic, external vendor"
              value={waitingPerson}
              aria-describedby={
                (waitingPersonTouched || showMissingNextActionWarning) &&
                waitingPerson.trim().length > 0 &&
                !card.nextActionAt &&
                !card.archived &&
                card.status !== 'done'
                  ? 'detail-waiting-on-warning'
                  : undefined
              }
              onChange={(event) => {
                setWaitingPerson(event.target.value);
                if (!event.target.value.trim()) {
                  setShowMissingNextActionWarning(false);
                }
              }}
              onBlur={() => setWaitingPersonTouched(true)}
              className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm text-slate-900"
            />
          </div>
          <div>
            <label
              htmlFor="detail-waiting-on-reason"
              className="block text-xs font-semibold text-slate-700"
            >
              Reason (optional)
            </label>
            <input
              id="detail-waiting-on-reason"
              type="text"
              maxLength={200}
              placeholder="e.g. Callback, quote, parts delivery"
              value={waitingReason}
              onChange={(event) => setWaitingReason(event.target.value)}
              className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm text-slate-900"
            />
          </div>
        </div>
        {card.waitingOn?.since ? (
          <p className="text-xs text-slate-500">
            Waiting since {formatDateTime(card.waitingOn.since)}
          </p>
        ) : null}
        {(waitingPersonTouched || showMissingNextActionWarning) &&
        waitingPerson.trim().length > 0 &&
        !card.nextActionAt &&
        !card.archived &&
        card.status !== 'done' ? (
          <div
            id="detail-waiting-on-warning"
            role="status"
            aria-live="polite"
            className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-xs text-amber-950"
          >
            <p>
              No resurface date set. You can still save now, or pick a check-back time so this card
              comes back for review.
            </p>
            {onSetCheckBack ? (
              <div className="flex flex-wrap gap-1.5">
                {buildNextActionPresets(new Date())
                  .filter(
                    (preset) =>
                      preset.id === 'two' || preset.id === 'three' || preset.id === 'monday',
                  )
                  .map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => onSetCheckBack(preset.nextActionAt)}
                      className="min-h-9 rounded-lg border border-amber-300 bg-white px-2.5 text-xs font-semibold text-amber-950 hover:bg-amber-100"
                    >
                      Check back {preset.label}
                    </button>
                  ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </fieldset>

      <div className="space-y-3 rounded-xl border border-slate-200 bg-slate-50 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor="detail-recurrence" className="block text-xs font-semibold text-slate-700">
            Repeat schedule
          </label>
          {recurrenceForm.mode !== 'none' ? (
            <span className="text-xs font-medium text-sky-800">
              {describeRecurrence(formStateToRecurrence(recurrenceForm))}
            </span>
          ) : null}
        </div>

        <Select
          id="detail-recurrence"
          aria-label="Recurrence"
          value={recurrenceForm.mode}
          onChange={(event) => {
            const nextMode = event.target.value as RecurrenceMode;
            setRecurrenceForm((prev) => ({ ...prev, mode: nextMode }));
          }}
          wrapperClassName="w-full"
        >
          <option value="none">Does not repeat</option>
          <option value="daily">Every day</option>
          <option value="weekly">Every week</option>
          <option value="monthly">Every month</option>
          <option value="monthly_nth_weekday">Monthly on weekday</option>
          <option value="interval_after_completion">
            After completion (every N days/weeks/months)
          </option>
          <option value="cron">Custom schedule (advanced)</option>
        </Select>

        {recurrenceForm.mode === 'daily' ? (
          <div className="max-w-44">
            <label htmlFor="detail-recurrence-time" className="block text-xs text-slate-600">
              At time
            </label>
            <input
              id="detail-recurrence-time"
              type="time"
              value={recurrenceForm.time}
              onChange={(event) =>
                setRecurrenceForm((prev) => ({ ...prev, time: event.target.value || '09:00' }))
              }
              className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
            />
          </div>
        ) : null}

        {recurrenceForm.mode === 'weekly' ? (
          <div className="space-y-2.5">
            <div>
              <span className="block text-xs text-slate-600">Repeat on</span>
              <div
                role="group"
                aria-label="Repeat on weekdays"
                className="mt-1.5 flex flex-wrap gap-1.5"
              >
                {WEEKDAY_OPTIONS.map((day) => {
                  const selected = recurrenceForm.weekdays.includes(day.value);
                  return (
                    <button
                      key={day.value}
                      type="button"
                      aria-pressed={selected}
                      aria-label={day.fullLabel}
                      onClick={() => {
                        setRecurrenceForm((prev) => {
                          const exists = prev.weekdays.includes(day.value);
                          if (exists && prev.weekdays.length === 1) {
                            return prev;
                          }
                          const nextDays = exists
                            ? prev.weekdays.filter((d) => d !== day.value)
                            : [...prev.weekdays, day.value].sort((a, b) => a - b);
                          return { ...prev, weekdays: nextDays };
                        });
                      }}
                      className={[
                        'min-h-10 min-w-11 rounded-xl px-2.5 text-xs font-semibold transition',
                        selected
                          ? 'bg-slate-900 text-white'
                          : 'border border-slate-300 bg-white text-slate-700 hover:bg-slate-100',
                      ].join(' ')}
                    >
                      {day.shortLabel}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="max-w-44">
              <label htmlFor="detail-recurrence-time" className="block text-xs text-slate-600">
                At time
              </label>
              <input
                id="detail-recurrence-time"
                type="time"
                value={recurrenceForm.time}
                onChange={(event) =>
                  setRecurrenceForm((prev) => ({ ...prev, time: event.target.value || '09:00' }))
                }
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
              />
            </div>
          </div>
        ) : null}

        {recurrenceForm.mode === 'monthly' ? (
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="detail-recurrence-dom" className="block text-xs text-slate-600">
                Day of month (1–31)
              </label>
              <input
                id="detail-recurrence-dom"
                type="number"
                min={1}
                max={31}
                value={recurrenceForm.dayOfMonth}
                onChange={(event) =>
                  setRecurrenceForm((prev) => ({
                    ...prev,
                    dayOfMonth: Number(event.target.value) || 1,
                  }))
                }
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
              />
            </div>
            <div>
              <label htmlFor="detail-recurrence-time" className="block text-xs text-slate-600">
                At time
              </label>
              <input
                id="detail-recurrence-time"
                type="time"
                value={recurrenceForm.time}
                onChange={(event) =>
                  setRecurrenceForm((prev) => ({ ...prev, time: event.target.value || '09:00' }))
                }
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
              />
            </div>
          </div>
        ) : null}

        {recurrenceForm.mode === 'monthly_nth_weekday' ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div>
              <label htmlFor="detail-recurrence-ordinal" className="block text-xs text-slate-600">
                Week of month
              </label>
              <Select
                id="detail-recurrence-ordinal"
                value={recurrenceForm.monthlyOrdinal}
                onChange={(event) =>
                  setRecurrenceForm((prev) => ({
                    ...prev,
                    monthlyOrdinal: Number(event.target.value) as MonthlyWeekdayOrdinal,
                  }))
                }
                wrapperClassName="mt-1 w-full"
              >
                {MONTHLY_WEEKDAY_ORDINALS.map((ordinal) => (
                  <option key={ordinal.value} value={ordinal.value}>
                    {ordinal.label}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <label
                htmlFor="detail-recurrence-monthly-weekday"
                className="block text-xs text-slate-600"
              >
                Day of week
              </label>
              <Select
                id="detail-recurrence-monthly-weekday"
                value={recurrenceForm.monthlyWeekday}
                onChange={(event) =>
                  setRecurrenceForm((prev) => ({
                    ...prev,
                    monthlyWeekday: Number(event.target.value),
                  }))
                }
                wrapperClassName="mt-1 w-full"
              >
                {WEEKDAY_OPTIONS.map((day) => (
                  <option key={day.value} value={day.value}>
                    {day.fullLabel}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <label htmlFor="detail-recurrence-time" className="block text-xs text-slate-600">
                At time
              </label>
              <input
                id="detail-recurrence-time"
                type="time"
                value={recurrenceForm.time}
                onChange={(event) =>
                  setRecurrenceForm((prev) => ({ ...prev, time: event.target.value || '09:00' }))
                }
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
              />
            </div>
          </div>
        ) : null}

        {recurrenceForm.mode === 'interval_after_completion' ? (
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label htmlFor="detail-interval-every" className="block text-xs text-slate-600">
                Every
              </label>
              <input
                id="detail-interval-every"
                type="number"
                min={1}
                max={3650}
                value={recurrenceForm.intervalEvery}
                onChange={(event) =>
                  setRecurrenceForm((prev) => ({
                    ...prev,
                    intervalEvery: Number(event.target.value),
                  }))
                }
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
              />
            </div>
            <div>
              <label htmlFor="detail-interval-unit" className="block text-xs text-slate-600">
                Unit
              </label>
              <Select
                id="detail-interval-unit"
                value={recurrenceForm.intervalUnit}
                onChange={(event) =>
                  setRecurrenceForm((prev) => ({
                    ...prev,
                    intervalUnit: event.target.value as RecurrenceUnit,
                  }))
                }
                wrapperClassName="mt-1 w-full"
              >
                <option value="days">days</option>
                <option value="weeks">weeks</option>
                <option value="months">months</option>
              </Select>
            </div>
          </div>
        ) : null}

        {recurrenceForm.mode === 'cron' ? (
          <div>
            <label htmlFor="detail-cron-expr" className="block text-xs text-slate-600">
              5-field cron expression
            </label>
            <input
              id="detail-cron-expr"
              type="text"
              value={recurrenceForm.cronExpression}
              onChange={(event) =>
                setRecurrenceForm((prev) => ({ ...prev, cronExpression: event.target.value }))
              }
              placeholder="0 9 * * 6"
              className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 font-mono text-sm"
            />
          </div>
        ) : null}

        {recurrenceForm.mode !== 'none' ? (
          <div className="space-y-2 border-t border-slate-200 pt-3">
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs font-medium text-slate-800">
              <input
                type="checkbox"
                checked={recurrenceForm.autoDefer}
                onChange={(event) =>
                  setRecurrenceForm((prev) => ({ ...prev, autoDefer: event.target.checked }))
                }
                className="h-4 w-4 rounded border-slate-300 text-sky-600"
              />
              Auto-hide until close to due
            </label>
            <div>
              <label htmlFor="detail-lead-days" className="block text-xs text-slate-600">
                Reappear N days before due
              </label>
              <input
                id="detail-lead-days"
                type="number"
                min={0}
                max={365}
                inputMode="numeric"
                placeholder="Smart default"
                value={recurrenceForm.leadDaysInput}
                onChange={(event) =>
                  setRecurrenceForm((prev) => ({ ...prev, leadDaysInput: event.target.value }))
                }
                className="mt-1 min-h-11 w-full max-w-44 rounded-xl border border-slate-300 bg-white px-3 text-sm"
              />
              <p className="mt-1 text-xs text-slate-500">
                {parseLeadDaysInput(recurrenceForm.leadDaysInput) === 'invalid'
                  ? 'Enter a whole number from 0 to 365, or leave blank for the smart default.'
                  : recurrenceForm.leadDaysInput.trim().length > 0
                    ? `Custom: reappear ${recurrenceForm.leadDaysInput.trim()} days before due.`
                    : describeSmartLeadDays(
                        formStateToRecurrence({ ...recurrenceForm, leadDaysInput: '' }),
                      )}
              </p>
            </div>
          </div>
        ) : null}

        {recurrenceForm.mode !== 'none' ? (
          <details className="pt-1">
            <summary className="cursor-pointer text-xs font-medium text-slate-600 hover:text-slate-900">
              Advanced: Timezone override (optional)
            </summary>
            <div className="mt-2">
              <label htmlFor="detail-recurrence-tz" className="block text-xs text-slate-600">
                IANA timezone (leave blank for household default)
              </label>
              <input
                id="detail-recurrence-tz"
                type="text"
                value={recurrenceForm.timezone}
                onChange={(event) =>
                  setRecurrenceForm((prev) => ({ ...prev, timezone: event.target.value }))
                }
                placeholder="Uses household timezone"
                className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm"
              />
            </div>
          </details>
        ) : null}

        {!recurrencesEqual(formStateToRecurrence(recurrenceForm), card.recurrence) ? (
          <p className="text-xs font-medium text-amber-800">
            Click Save changes below before using Complete &amp; Reset so your updated schedule
            applies.
          </p>
        ) : null}
      </div>

      <div className="flex justify-end">
        <button
          type="submit"
          disabled={saveCardMutation.isPending}
          className="min-h-11 rounded-xl bg-slate-900 px-5 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
        >
          {saveCardMutation.isPending ? 'Saving…' : 'Save changes'}
        </button>
      </div>
    </form>
  );
}
