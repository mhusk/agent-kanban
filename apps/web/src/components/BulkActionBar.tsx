import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BulkCardUpdateItem, Card, CardStatus } from '@agent-kanban/shared';
import { invalidateCardsAndTags } from '../hooks/useFilteredCards.js';
import {
  bulkCompleteCards,
  bulkUpdateCards,
  createIdempotencyKey,
  fetchHouseholdUsers,
  isApiError,
} from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import { buildSnoozePresets } from '../lib/scheduleUi.js';
import { TagPicker } from './TagPicker.js';

type BulkPanel = 'status' | 'tags' | 'assign' | 'schedule';
type TagMode = 'add' | 'remove';

const BULK_STATUSES: readonly { status: CardStatus; label: string }[] = [
  { status: 'todo', label: 'To-Do' },
  { status: 'doing', label: 'Doing' },
  { status: 'blocked', label: 'Blocked' },
];

const actionButtonClass =
  'inline-flex min-h-11 shrink-0 items-center rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60';

export interface BulkActionBarProps {
  selectedCards: readonly Card[];
  orderedCount: number;
  onSelectAll: () => void;
  onClear: () => void;
}

export function SelectModeButton({ pressed, onClick }: { pressed: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={[
        'min-h-11 shrink-0 rounded-xl border px-3 text-xs font-semibold',
        pressed
          ? 'border-sky-700 bg-sky-700 text-white'
          : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-100',
      ].join(' ')}
    >
      Select
    </button>
  );
}

function cardCountLabel(count: number): string {
  return count === 1 ? '1 card' : `${count} cards`;
}

function updatesFor(
  cards: readonly Card[],
  patch: Omit<BulkCardUpdateItem, 'cardId'>,
): BulkCardUpdateItem[] {
  return cards.map((card) => ({ cardId: card.id, ...patch }));
}

function dueIsoFromDateInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return null;
  }
  return `${trimmed}T00:00:00.000Z`;
}

function snoozeIsoFromLocalInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString();
}

function errorMessage(error: unknown): string {
  if (isApiError(error) || error instanceof Error) {
    return error.message;
  }
  return 'Unable to update the selected cards.';
}

export function BulkActionBar({
  selectedCards,
  orderedCount,
  onSelectAll,
  onClear,
}: BulkActionBarProps) {
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const [panel, setPanel] = useState<BulkPanel | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [tagMode, setTagMode] = useState<TagMode>('add');
  const [draftTags, setDraftTags] = useState<string[]>([]);
  const [assigneeIds, setAssigneeIds] = useState<string[]>([]);
  const [dueDate, setDueDate] = useState('');
  const [dueFirm, setDueFirm] = useState(false);
  const [customSnooze, setCustomSnooze] = useState('');

  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: ({ signal }) => fetchHouseholdUsers(getAccessToken, signal),
    staleTime: 60_000,
  });

  const mutation = useMutation({
    mutationFn: async (action: { label: string; run: () => Promise<string> }) => action.run(),
    onSuccess: async (message) => {
      setActionError(null);
      setNotice(message);
      setDraftTags([]);
      setAssigneeIds([]);
      await invalidateCardsAndTags(queryClient);
    },
    onError: (error: unknown) => {
      setNotice(null);
      setActionError(errorMessage(error));
    },
  });

  if (selectedCards.length === 0) {
    return null;
  }

  const pending = mutation.isPending;
  const countLabel = cardCountLabel(selectedCards.length);
  const allPinned = selectedCards.every((card) => card.pinned);
  const snoozePresets = buildSnoozePresets(new Date());

  const runUpdate = (label: string, patch: Omit<BulkCardUpdateItem, 'cardId'>) => {
    const updates = updatesFor(selectedCards, patch);
    mutation.mutate({
      label,
      run: async () => {
        await bulkUpdateCards(getAccessToken, { updates }, createIdempotencyKey('bulk-update'));
        return label;
      },
    });
  };

  const runComplete = () => {
    const cardIds = selectedCards.map((card) => card.id);
    mutation.mutate({
      label: `Completed ${countLabel}.`,
      run: async () => {
        const result = await bulkCompleteCards(
          getAccessToken,
          { cardIds },
          createIdempotencyKey('bulk-complete'),
        );
        if (result.recurringResetCardIds.length > 0) {
          return `Completed ${cardCountLabel(result.cards.length)}. Reset ${cardCountLabel(result.recurringResetCardIds.length)}.`;
        }
        return `Completed ${cardCountLabel(result.cards.length)}.`;
      },
    });
  };

  const togglePanel = (next: BulkPanel) => {
    setPanel((current) => (current === next ? null : next));
  };

  const applyTags = () => {
    if (draftTags.length === 0) {
      return;
    }
    runUpdate(
      tagMode === 'add' ? `Added tags on ${countLabel}.` : `Removed tags on ${countLabel}.`,
      {
        ...(tagMode === 'add' ? { addTags: [...draftTags] } : { removeTags: [...draftTags] }),
      },
    );
  };

  const applyAssignees = () => {
    if (assigneeIds.length === 0) {
      return;
    }
    runUpdate(`Assigned ${countLabel}.`, { addAssignedUserIds: [...assigneeIds] });
  };

  const applyDue = () => {
    const due = dueIsoFromDateInput(dueDate);
    if (due === null) {
      return;
    }
    runUpdate(`Updated due dates on ${countLabel}.`, {
      due,
      dueFirm,
      dueHasTime: false,
    });
  };

  const applyCustomSnooze = () => {
    const deferUntil = snoozeIsoFromLocalInput(customSnooze);
    if (deferUntil === null) {
      return;
    }
    runUpdate(`Snoozed ${countLabel}.`, {
      nextActionAt: deferUntil,
      nextActionReason: 'deferred',
    });
  };

  return (
    <>
      <div aria-hidden="true" className="h-36" />
      <div className="pointer-events-none fixed inset-x-0 bottom-[calc(3.5rem+var(--safe-area-bottom))] z-40 px-3">
        <div
          role="region"
          aria-label="Bulk actions"
          aria-busy={pending}
          className="pointer-events-auto mx-auto w-full max-w-xl rounded-2xl border border-slate-200 bg-white shadow-lg"
        >
          <div className="flex items-center justify-between gap-2 px-3 pt-3 pb-2">
            <p className="text-sm font-semibold text-slate-900 tabular-nums">
              {selectedCards.length} selected
            </p>
            <div className="flex shrink-0 gap-1.5">
              <button
                type="button"
                disabled={pending || orderedCount === 0}
                onClick={onSelectAll}
                className={actionButtonClass}
              >
                Select all
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={onClear}
                className={actionButtonClass}
              >
                Clear
              </button>
            </div>
          </div>

          {notice ? (
            <p role="status" className="px-3 pb-2 text-xs font-medium text-emerald-800">
              {notice}
            </p>
          ) : null}
          {actionError ? (
            <p role="alert" className="px-3 pb-2 text-xs font-medium text-rose-700">
              {actionError}
            </p>
          ) : null}

          {panel ? (
            <div className="min-w-0 border-t border-slate-100 px-3 py-3">
              <BulkPanelBody
                panel={panel}
                pending={pending}
                tagMode={tagMode}
                draftTags={draftTags}
                assigneeIds={assigneeIds}
                users={usersQuery.data ?? []}
                usersError={usersQuery.error}
                dueDate={dueDate}
                dueFirm={dueFirm}
                customSnooze={customSnooze}
                snoozePresets={snoozePresets}
                onTagMode={setTagMode}
                onDraftTags={setDraftTags}
                onToggleAssignee={(userId) => {
                  setAssigneeIds((current) =>
                    current.includes(userId)
                      ? current.filter((id) => id !== userId)
                      : [...current, userId],
                  );
                }}
                onDueDate={setDueDate}
                onDueFirm={setDueFirm}
                onCustomSnooze={setCustomSnooze}
                onStatus={(status) => {
                  const label =
                    BULK_STATUSES.find((item) => item.status === status)?.label ?? status;
                  runUpdate(`Moved ${countLabel} to ${label}.`, { status });
                }}
                onApplyTags={applyTags}
                onApplyAssignees={applyAssignees}
                onApplyDue={applyDue}
                onClearDue={() => {
                  runUpdate(`Cleared due dates on ${countLabel}.`, {
                    due: null,
                    dueFirm: false,
                    dueHasTime: false,
                  });
                }}
                onSnooze={(deferUntil) => {
                  runUpdate(
                    deferUntil === null ? `Woke ${countLabel}.` : `Snoozed ${countLabel}.`,
                    {
                      nextActionAt: deferUntil,
                      nextActionReason: deferUntil === null ? null : 'deferred',
                    },
                  );
                }}
                onApplyCustomSnooze={applyCustomSnooze}
              />
            </div>
          ) : null}

          <div className="overflow-x-auto px-3 pb-3">
            <div className="flex w-max gap-1.5">
              <PanelButton
                label="Status"
                pressed={panel === 'status'}
                disabled={pending}
                onClick={() => togglePanel('status')}
              />
              <button
                type="button"
                disabled={pending}
                onClick={runComplete}
                className={actionButtonClass}
              >
                Complete
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() => runUpdate(`Archived ${countLabel}.`, { archived: true })}
                className={actionButtonClass}
              >
                Archive
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() => runUpdate(`Unarchived ${countLabel}.`, { archived: false })}
                className={actionButtonClass}
              >
                Unarchive
              </button>
              <PanelButton
                label="Tags"
                pressed={panel === 'tags'}
                disabled={pending}
                onClick={() => togglePanel('tags')}
              />
              <PanelButton
                label="Assign"
                pressed={panel === 'assign'}
                disabled={pending}
                onClick={() => togglePanel('assign')}
              />
              <PanelButton
                label="Due / Snooze"
                pressed={panel === 'schedule'}
                disabled={pending}
                onClick={() => togglePanel('schedule')}
              />
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  runUpdate(allPinned ? `Unpinned ${countLabel}.` : `Pinned ${countLabel}.`, {
                    pinned: !allPinned,
                  })
                }
                className={actionButtonClass}
              >
                {allPinned ? 'Unpin' : 'Pin'}
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  runUpdate(`Requested rescore for ${countLabel}.`, { rescoreRequested: true })
                }
                className={actionButtonClass}
              >
                Rescore
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

function PanelButton({
  label,
  pressed,
  disabled,
  onClick,
}: {
  label: string;
  pressed: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-expanded={pressed}
      disabled={disabled}
      onClick={onClick}
      className={[actionButtonClass, pressed ? 'border-sky-700 bg-sky-50 text-sky-950' : ''].join(
        ' ',
      )}
    >
      {label}
    </button>
  );
}

function BulkPanelBody({
  panel,
  pending,
  tagMode,
  draftTags,
  assigneeIds,
  users,
  usersError,
  dueDate,
  dueFirm,
  customSnooze,
  snoozePresets,
  onTagMode,
  onDraftTags,
  onToggleAssignee,
  onDueDate,
  onDueFirm,
  onCustomSnooze,
  onStatus,
  onApplyTags,
  onApplyAssignees,
  onApplyDue,
  onClearDue,
  onSnooze,
  onApplyCustomSnooze,
}: {
  panel: BulkPanel;
  pending: boolean;
  tagMode: TagMode;
  draftTags: string[];
  assigneeIds: readonly string[];
  users: readonly { id: string; displayName: string }[];
  usersError: unknown;
  dueDate: string;
  dueFirm: boolean;
  customSnooze: string;
  snoozePresets: readonly { id: string; label: string; deferUntil: string }[];
  onTagMode: (mode: TagMode) => void;
  onDraftTags: (tags: string[]) => void;
  onToggleAssignee: (userId: string) => void;
  onDueDate: (value: string) => void;
  onDueFirm: (value: boolean) => void;
  onCustomSnooze: (value: string) => void;
  onStatus: (status: CardStatus) => void;
  onApplyTags: () => void;
  onApplyAssignees: () => void;
  onApplyDue: () => void;
  onClearDue: () => void;
  onSnooze: (deferUntil: string | null) => void;
  onApplyCustomSnooze: () => void;
}) {
  switch (panel) {
    case 'status':
      return (
        <div role="group" aria-label="Status" className="flex flex-wrap gap-1.5">
          {BULK_STATUSES.map((item) => (
            <button
              key={item.status}
              type="button"
              disabled={pending}
              onClick={() => onStatus(item.status)}
              className={actionButtonClass}
            >
              {item.label}
            </button>
          ))}
        </div>
      );
    case 'tags':
      return (
        <div className="space-y-3">
          <div role="group" aria-label="Tag changes" className="flex gap-1.5">
            <button
              type="button"
              aria-pressed={tagMode === 'add'}
              onClick={() => onTagMode('add')}
              className={actionButtonClass}
            >
              Add
            </button>
            <button
              type="button"
              aria-pressed={tagMode === 'remove'}
              onClick={() => onTagMode('remove')}
              className={actionButtonClass}
            >
              Remove
            </button>
          </div>
          <TagPicker
            id="bulk-tags"
            value={draftTags}
            onChange={onDraftTags}
            disabled={pending}
            menuPlacement="up"
          />
          <button
            type="button"
            disabled={pending || draftTags.length === 0}
            onClick={onApplyTags}
            className={actionButtonClass}
          >
            {tagMode === 'add' ? 'Add tags' : 'Remove tags'}
          </button>
        </div>
      );
    case 'assign':
      return (
        <div className="space-y-3">
          {usersError ? (
            <p role="alert" className="text-xs text-rose-700">
              {usersError instanceof Error
                ? usersError.message
                : 'Unable to load household members.'}
            </p>
          ) : (
            <fieldset className="min-w-0 space-y-1">
              <legend className="text-xs font-semibold text-slate-700">Household members</legend>
              {users.map((user) => (
                <label
                  key={user.id}
                  className="flex min-h-11 items-center gap-2 text-sm text-slate-800"
                >
                  <input
                    type="checkbox"
                    checked={assigneeIds.includes(user.id)}
                    onChange={() => onToggleAssignee(user.id)}
                    className="h-4 w-4 rounded border-slate-300"
                  />
                  {user.displayName}
                </label>
              ))}
            </fieldset>
          )}
          <button
            type="button"
            disabled={pending || assigneeIds.length === 0}
            onClick={onApplyAssignees}
            className={actionButtonClass}
          >
            Assign
          </button>
        </div>
      );
    case 'schedule':
      return (
        <div className="space-y-3">
          <div className="flex min-w-0 flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1">
              <label htmlFor="bulk-due-date" className="block text-xs font-semibold text-slate-700">
                Due date
              </label>
              <input
                id="bulk-due-date"
                type="date"
                value={dueDate}
                disabled={pending}
                onChange={(event) => onDueDate(event.target.value)}
                className="mt-1 min-h-11 w-full min-w-0 rounded-xl border border-slate-300 px-3 text-sm"
              />
            </div>
            <label className="inline-flex min-h-11 items-center gap-2 text-xs font-medium text-slate-800">
              <input
                type="checkbox"
                checked={dueFirm}
                disabled={pending}
                onChange={(event) => onDueFirm(event.target.checked)}
                className="h-4 w-4 rounded border-slate-300"
              />
              Firm
            </label>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              disabled={pending || dueIsoFromDateInput(dueDate) === null}
              onClick={onApplyDue}
              className={actionButtonClass}
            >
              Set due
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={onClearDue}
              className={actionButtonClass}
            >
              Clear due
            </button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {snoozePresets.map((preset) => (
              <button
                key={preset.id}
                type="button"
                disabled={pending}
                onClick={() => onSnooze(preset.deferUntil)}
                className={actionButtonClass}
              >
                {preset.label}
              </button>
            ))}
            <button
              type="button"
              disabled={pending}
              onClick={() => onSnooze(null)}
              className={actionButtonClass}
            >
              Wake now
            </button>
          </div>
          <div className="flex min-w-0 flex-wrap items-end gap-2">
            <div className="min-w-0 flex-1">
              <label
                htmlFor="bulk-snooze-until"
                className="block text-xs font-semibold text-slate-700"
              >
                Pick a date and time
              </label>
              <input
                id="bulk-snooze-until"
                type="datetime-local"
                value={customSnooze}
                disabled={pending}
                onChange={(event) => onCustomSnooze(event.target.value)}
                className="mt-1 min-h-11 w-full min-w-0 rounded-xl border border-slate-300 px-3 text-sm"
              />
            </div>
            <button
              type="button"
              disabled={pending || snoozeIsoFromLocalInput(customSnooze) === null}
              onClick={onApplyCustomSnooze}
              className={actionButtonClass}
            >
              Snooze
            </button>
          </div>
        </div>
      );
    default: {
      const unreachable: never = panel;
      return unreachable;
    }
  }
}
