import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { BulkCardUpdateItem, Card, CardStatus, User } from '@agent-kanban/shared';
import { useToast } from './ToastProvider.js';
import { TagPicker } from './TagPicker.js';
import {
  bulkCompleteCards,
  bulkUpdateCards,
  createIdempotencyKey,
  isApiError,
} from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import { invalidateCardsAndTags } from '../hooks/useFilteredCards.js';
import { buildSnoozePresets } from '../lib/scheduleUi.js';
import { completeMessage, completeUndoUpdates, type QuickEditKind } from '../lib/shortcuts.js';
import {
  dueIsoDaysFromToday,
  dueIsoFromLocalDate,
  dueUpdates,
  firmToggleUpdates,
  memberToggleUpdates,
  perCardStatusUndo,
  sharedTags,
  snoozeIsoFromLocalInput,
  snoozeUpdates,
  statusUpdates,
  tagDeltaUpdates,
} from '../lib/quickEdit.js';

const STATUS_OPTIONS: readonly { id: CardStatus; label: string }[] = [
  { id: 'todo', label: 'To-Do' },
  { id: 'doing', label: 'Doing' },
  { id: 'blocked', label: 'Blocked' },
  { id: 'done', label: 'Complete' },
];

const DIALOG_TITLE: Record<QuickEditKind, string> = {
  status: 'Status',
  members: 'Members',
  tags: 'Tags',
  due: 'Due date',
  snooze: 'Snooze',
};

function errorMessage(error: unknown): string {
  if (isApiError(error) || error instanceof Error) {
    return error.message;
  }
  return 'Unable to update the card.';
}

function moveQuickOption(current: EventTarget | null, direction: 1 | -1): void {
  if (!(current instanceof HTMLElement)) {
    return;
  }
  const dialog = current.closest('dialog');
  if (!dialog) {
    return;
  }
  const options = [...dialog.querySelectorAll<HTMLElement>('[data-quick-option]')];
  const index = options.indexOf(current);
  const start = index < 0 ? 0 : index;
  const next = options[start + direction];
  next?.focus();
}

export function QuickActionPopover({
  kind,
  cards,
  users,
  onClose,
  onCards,
}: {
  kind: QuickEditKind | null;
  cards: readonly Card[];
  users: readonly User[];
  onClose: () => void;
  onCards: (cards: readonly Card[]) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const showToast = useToast();
  const [customSnooze, setCustomSnooze] = useState('');
  const [pending, setPending] = useState(false);
  const open = kind !== null && cards.length > 0;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (!open) {
      if (dialog.open) {
        const active = document.activeElement;
        if (active instanceof HTMLElement && dialog.contains(active)) {
          active.blur();
        }
        dialog.close();
      }
      return;
    }
    const timer = window.setTimeout(() => {
      if (!dialog.open) {
        dialog.showModal();
      }
      const target =
        kind === 'tags'
          ? dialog.querySelector<HTMLElement>('input')
          : dialog.querySelector<HTMLElement>('[data-initial-focus]');
      target?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open, kind, users.length]);

  const refresh = async () => {
    await invalidateCardsAndTags(queryClient);
    await queryClient.invalidateQueries({ queryKey: ['card'] });
  };

  const finish = (nextCards?: readonly Card[]) => {
    if (nextCards) {
      onCards(nextCards);
    }
    onClose();
  };

  const runBulk = async (updates: BulkCardUpdateItem[], scope: string) => {
    if (updates.length === 0 || pending) {
      return null;
    }
    setPending(true);
    try {
      const next = await bulkUpdateCards(getAccessToken, { updates }, createIdempotencyKey(scope));
      await refresh();
      return next;
    } catch (error) {
      showToast({ message: errorMessage(error) });
      return null;
    } finally {
      setPending(false);
    }
  };

  const applyStatus = async (status: CardStatus) => {
    if (status === 'done') {
      setPending(true);
      try {
        const result = await bulkCompleteCards(
          getAccessToken,
          { cardIds: cards.map((card) => card.id) },
          createIdempotencyKey('quick-complete'),
        );
        const undo = completeUndoUpdates(cards, result.recurringResetCardIds);
        await refresh();
        showToast({
          message: completeMessage(cards, result.recurringResetCardIds),
          ...(undo.length > 0
            ? {
                undo: async () => {
                  await bulkUpdateCards(
                    getAccessToken,
                    { updates: undo },
                    createIdempotencyKey('quick-complete-undo'),
                  );
                  await refresh();
                },
              }
            : {}),
        });
        finish(result.cards);
      } catch (error) {
        showToast({ message: errorMessage(error) });
      } finally {
        setPending(false);
      }
      return;
    }
    const undo = perCardStatusUndo(cards);
    const next = await runBulk(statusUpdates(cards, status), 'quick-status');
    if (!next) {
      return;
    }
    const label = STATUS_OPTIONS.find((option) => option.id === status)?.label ?? status;
    showToast({
      message:
        cards.length === 1 ? `Moved to ${label}.` : `Moved ${cards.length} cards to ${label}.`,
      undo: async () => {
        await bulkUpdateCards(
          getAccessToken,
          { updates: undo },
          createIdempotencyKey('quick-status-undo'),
        );
        await refresh();
      },
    });
    finish(next);
  };

  const applyDue = async (due: string | null) => {
    const next = await runBulk(dueUpdates(cards, due), 'quick-due');
    if (next) {
      finish(next);
    }
  };

  const applyFirm = async () => {
    const next = await runBulk(firmToggleUpdates(cards), 'quick-firm');
    if (next) {
      onCards(next);
    }
  };

  const applySnooze = async (deferUntil: string | null) => {
    const next = await runBulk(snoozeUpdates(cards, deferUntil), 'quick-snooze');
    if (next) {
      finish(next);
    }
  };

  const applyMember = async (userId: string, field: 'assignedUserIds' | 'awareUserIds') => {
    const next = await runBulk(memberToggleUpdates(cards, userId, field), 'quick-member');
    if (next) {
      finish(next);
    }
  };

  const applyTags = async (nextTags: string[]) => {
    const previous = sharedTags(cards);
    const next = await runBulk(tagDeltaUpdates(cards, previous, nextTags), 'quick-tags');
    if (next) {
      finish(next);
    }
  };

  const onDialogKeyDown = (event: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
      return;
    }
    if (!(event.target instanceof HTMLElement)) {
      return;
    }
    if (!event.target.closest('[data-quick-option]')) {
      return;
    }
    event.preventDefault();
    moveQuickOption(event.target, event.key === 'ArrowDown' ? 1 : -1);
  };

  const titleId = 'quick-action-title';
  const presets = buildSnoozePresets(new Date()).map((preset) =>
    preset.id === 'tomorrow' ? { ...preset, label: 'Tomorrow AM' } : preset,
  );

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onKeyDown={onDialogKeyDown}
      onClose={onClose}
      className="m-auto max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-xl"
    >
      {kind ? (
        <div className="p-5">
          <div className="flex items-center justify-between gap-3">
            <h2 id={titleId} className="text-lg font-semibold">
              {DIALOG_TITLE[kind]}
            </h2>
            <button
              type="button"
              onClick={onClose}
              className="min-h-11 rounded-xl border border-slate-200 px-3 text-sm font-medium text-slate-700 hover:bg-slate-100"
            >
              Close
            </button>
          </div>
          <div className="mt-4">
            {kind === 'status' ? (
              <div className="grid gap-2">
                {STATUS_OPTIONS.map((option, index) => (
                  <button
                    key={option.id}
                    type="button"
                    data-quick-option="true"
                    data-initial-focus={index === 0 ? 'true' : undefined}
                    disabled={pending}
                    onClick={() => {
                      void applyStatus(option.id);
                    }}
                    className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-left text-sm font-medium text-slate-900 hover:bg-slate-100 disabled:opacity-60"
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            ) : null}
            {kind === 'members' ? (
              <ul className="space-y-3">
                {users.map((member, index) => (
                  <li key={member.id} className="rounded-xl border border-slate-200 p-3">
                    <p className="text-sm font-medium text-slate-900">
                      {member.displayName}{' '}
                      <span className="font-normal text-slate-500">@{member.handle}</span>
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        data-quick-option="true"
                        data-initial-focus={index === 0 ? 'true' : undefined}
                        aria-pressed={cards.every((card) =>
                          card.assignedUserIds.includes(member.id),
                        )}
                        disabled={pending}
                        onClick={() => {
                          void applyMember(member.id, 'assignedUserIds');
                        }}
                        className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
                      >
                        Assigned
                      </button>
                      <button
                        type="button"
                        data-quick-option="true"
                        aria-pressed={cards.every((card) => card.awareUserIds.includes(member.id))}
                        disabled={pending}
                        onClick={() => {
                          void applyMember(member.id, 'awareUserIds');
                        }}
                        className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
                      >
                        Aware
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            ) : null}
            {kind === 'tags' ? (
              <TagPicker
                id="quick-edit-tags"
                value={sharedTags(cards)}
                onChange={(next) => {
                  void applyTags(next);
                }}
              />
            ) : null}
            {kind === 'due' ? (
              <div className="space-y-3">
                <div className="grid gap-2">
                  {[
                    { id: 'today', label: 'Today', due: dueIsoDaysFromToday(new Date(), 0) },
                    { id: 'tomorrow', label: 'Tomorrow', due: dueIsoDaysFromToday(new Date(), 1) },
                    { id: 'week', label: 'Next Week', due: dueIsoDaysFromToday(new Date(), 7) },
                  ].map((option, index) => (
                    <button
                      key={option.id}
                      type="button"
                      data-quick-option="true"
                      data-initial-focus={index === 0 ? 'true' : undefined}
                      disabled={pending}
                      onClick={() => {
                        void applyDue(option.due);
                      }}
                      className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-left text-sm font-medium text-slate-900 hover:bg-slate-100 disabled:opacity-60"
                    >
                      {option.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    data-quick-option="true"
                    disabled={pending}
                    onClick={() => {
                      void applyDue(null);
                    }}
                    className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-left text-sm font-medium text-slate-900 hover:bg-slate-100 disabled:opacity-60"
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    data-quick-option="true"
                    aria-pressed={cards.length > 0 && cards.every((card) => card.dueFirm)}
                    disabled={pending}
                    onClick={() => {
                      void applyFirm();
                    }}
                    className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-left text-sm font-medium text-slate-900 hover:bg-slate-100 disabled:opacity-60"
                  >
                    Firm
                  </button>
                </div>
                <label
                  className="block text-xs font-semibold text-slate-700"
                  htmlFor="quick-due-date"
                >
                  Date
                  <input
                    id="quick-due-date"
                    data-quick-option="true"
                    type="date"
                    disabled={pending}
                    onChange={(event) => {
                      const due = dueIsoFromLocalDate(event.target.value);
                      if (due) {
                        void applyDue(due);
                      }
                    }}
                    className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 px-3 text-sm"
                  />
                </label>
              </div>
            ) : null}
            {kind === 'snooze' ? (
              <div className="space-y-3">
                <div className="grid gap-2">
                  {presets.map((preset, index) => (
                    <button
                      key={preset.id}
                      type="button"
                      data-quick-option="true"
                      data-initial-focus={index === 0 ? 'true' : undefined}
                      disabled={pending}
                      onClick={() => {
                        void applySnooze(preset.deferUntil);
                      }}
                      className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-left text-sm font-medium text-slate-900 hover:bg-slate-100 disabled:opacity-60"
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <label
                  className="block text-xs font-semibold text-slate-700"
                  htmlFor="quick-snooze-custom"
                >
                  Custom
                  <input
                    id="quick-snooze-custom"
                    data-quick-option="true"
                    type="datetime-local"
                    value={customSnooze}
                    disabled={pending}
                    onChange={(event) => setCustomSnooze(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== 'Enter') {
                        return;
                      }
                      event.preventDefault();
                      const deferUntil = snoozeIsoFromLocalInput(customSnooze);
                      if (deferUntil) {
                        void applySnooze(deferUntil);
                      }
                    }}
                    className="mt-1 min-h-11 w-full rounded-xl border border-slate-300 px-3 text-sm"
                  />
                </label>
                <button
                  type="button"
                  data-quick-option="true"
                  disabled={pending}
                  onClick={() => {
                    void applySnooze(null);
                  }}
                  className="min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-left text-sm font-medium text-slate-900 hover:bg-slate-100 disabled:opacity-60"
                >
                  Wake now
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </dialog>
  );
}
