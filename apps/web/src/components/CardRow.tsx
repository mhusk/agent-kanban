import {
  memo,
  type CSSProperties,
  type HTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from 'react';
import type { Card, User } from '@agent-kanban/shared';
import { Check, MessageSquare, Pin } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import type { ListSelection } from '../hooks/useCardSelection.js';
import { useCardCursor } from '../hooks/useListKeyboardNav.js';
import {
  formatChecklistChip,
  formatDueMeta,
  getChecklistProgress,
  getUserInitials,
} from '../lib/format.js';
import { describeRecurrence } from '../lib/recurrenceUi.js';

export interface CardRowSelection {
  selected: boolean;
  revealCheckbox: boolean;
  selectMode: boolean;
  onToggle: (shiftKey: boolean) => void;
}

export function cardRowSelection(selection: ListSelection, cardId: string): CardRowSelection {
  return {
    selected: selection.isSelected(cardId),
    revealCheckbox: selection.selectMode || selection.selectedCount > 0,
    selectMode: selection.selectMode,
    onToggle: (shiftKey: boolean) => selection.toggleCard(cardId, shiftKey),
  };
}

export interface CardRowProps {
  card: Card;
  usersById: ReadonlyMap<string, User>;
  showArchivedBadge?: boolean;
  selection?: CardRowSelection;
  linkState?: unknown;
  extra?: ReactNode;
  element?: 'li' | 'div';
  sortable?: {
    setNodeRef: (element: HTMLElement | null) => void;
    style?: CSSProperties;
    isDragging: boolean;
    attributes?: HTMLAttributes<HTMLElement>;
    listeners?: HTMLAttributes<HTMLElement>;
  };
}

function getPriorityBadgeClasses(score: number | null): string {
  if (score === null) {
    return 'bg-slate-100 text-slate-600 border-slate-200';
  }
  if (score >= 80) {
    return 'bg-rose-50 text-rose-800 border-rose-200';
  }
  if (score >= 50) {
    return 'bg-sky-50 text-sky-800 border-sky-200';
  }
  return 'bg-slate-100 text-slate-700 border-slate-200';
}

export function CardSelectionCheckbox({
  title,
  selected,
  reveal,
  onToggle,
}: {
  title: string;
  selected: boolean;
  reveal: boolean;
  onToggle: (shiftKey: boolean) => void;
}) {
  return (
    <span
      data-card-selection
      className={[
        'mt-0.5 shrink-0 items-center',
        reveal ? 'inline-flex' : 'selection-checkbox-hover',
      ].join(' ')}
    >
      <button
        type="button"
        role="checkbox"
        aria-checked={selected}
        aria-label={`Select ${title}`}
        onClick={(event) => {
          event.stopPropagation();
          onToggle(event.shiftKey);
        }}
        className={[
          'inline-flex h-4 w-4 items-center justify-center rounded border',
          selected ? 'border-sky-700 bg-sky-700 text-white' : 'border-slate-400 bg-white',
        ].join(' ')}
      >
        {selected ? <Check className="h-3 w-3" strokeWidth={3} aria-hidden="true" /> : null}
      </button>
    </span>
  );
}

function handleSelectionRowClick(
  event: MouseEvent<HTMLAnchorElement>,
  selection: CardRowSelection | undefined,
): void {
  if (!selection) {
    return;
  }
  if (!selection.selectMode && !event.shiftKey) {
    return;
  }
  event.preventDefault();
  selection.onToggle(event.shiftKey);
}

export const CardRow = memo(function CardRow({
  card,
  usersById,
  showArchivedBadge = false,
  selection,
  linkState,
  extra,
  element = 'li',
  sortable,
}: CardRowProps) {
  const location = useLocation();
  const dueMeta = formatDueMeta(card);
  const checklistProgress = getChecklistProgress(card);
  const checklistChip = checklistProgress.total > 0 ? formatChecklistChip(checklistProgress) : null;
  const cursor = useCardCursor(card.id);
  const Root = element;

  return (
    <Root
      ref={sortable?.setNodeRef}
      {...sortable?.attributes}
      {...sortable?.listeners}
      {...cursor.rowProps}
      style={sortable?.style}
      data-dragging={sortable?.isDragging ? 'true' : undefined}
      className={[
        'group flex min-w-0 flex-col rounded-2xl border bg-white p-4 shadow-xs hover:shadow-sm',
        sortable?.isDragging ? 'kanban-drop-placeholder' : '',
        selection?.selected ? 'border-sky-600' : 'border-slate-200 hover:border-slate-300',
        cursor.focused ? 'relative z-20 ring-2 ring-sky-600 ring-offset-2' : '',
      ].join(' ')}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        {selection ? (
          <CardSelectionCheckbox
            title={card.title}
            selected={selection.selected}
            reveal={selection.revealCheckbox}
            onToggle={selection.onToggle}
          />
        ) : null}
        <Link
          to={{ pathname: `/cards/${card.id}`, search: location.search }}
          state={linkState}
          onMouseDown={(event) => {
            if (!selection) {
              return;
            }
            if (!selection.selectMode && !event.shiftKey) {
              return;
            }
            event.preventDefault();
          }}
          onClick={(event) => handleSelectionRowClick(event, selection)}
          className="min-w-0 flex-1"
        >
          <div className="min-w-0">
            <div className="flex min-w-0 items-start justify-between gap-2.5">
              <div className="min-w-0 flex-1">
                <h3 className="text-sm font-semibold wrap-break-word text-slate-900">
                  {card.title}
                </h3>
                {card.priorityReason ? (
                  <p className="mt-1 line-clamp-1 text-xs text-slate-600">{card.priorityReason}</p>
                ) : null}
              </div>

              <span
                aria-label={
                  card.priorityScore !== null
                    ? `Priority score ${card.priorityScore}`
                    : 'Unscored priority'
                }
                className={[
                  'shrink-0 rounded-lg border px-2 py-0.5 text-xs font-semibold tabular-nums',
                  getPriorityBadgeClasses(card.priorityScore),
                ].join(' ')}
              >
                {card.priorityScore !== null ? card.priorityScore : 'Unscored'}
              </span>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
                {dueMeta !== null ? (
                  <span
                    className={[
                      'inline-flex items-center rounded-md px-2 py-0.5 font-medium',
                      dueMeta.isOverdue
                        ? 'bg-rose-100 text-rose-800'
                        : dueMeta.isFirm || dueMeta.isDueSoon
                          ? 'bg-amber-100 text-amber-900'
                          : 'bg-slate-100 text-slate-700',
                    ].join(' ')}
                  >
                    {dueMeta.label}
                    {dueMeta.isFirm ? ' · Firm' : ''}
                  </span>
                ) : null}

                {checklistChip ? (
                  <span
                    aria-label={checklistChip.ariaLabel}
                    className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 font-medium text-slate-700 tabular-nums"
                  >
                    {checklistChip.checkedLabel}
                    {checklistChip.declinedLabel ? (
                      <span className="text-rose-700">{checklistChip.declinedLabel}</span>
                    ) : null}
                  </span>
                ) : null}

                {card.commentCount > 0 ? (
                  <span
                    aria-label={`${card.commentCount} ${card.commentCount === 1 ? 'comment' : 'comments'}`}
                    className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 font-medium text-slate-700 tabular-nums"
                  >
                    <MessageSquare
                      className="h-3.5 w-3.5 shrink-0 text-slate-500"
                      aria-hidden="true"
                    />
                    {card.commentCount}
                  </span>
                ) : null}

                {card.pinned ? (
                  <span
                    title="Pinned"
                    aria-label="Pinned"
                    className="inline-flex items-center rounded-md border border-amber-400 bg-amber-50 p-1 text-amber-950"
                  >
                    <Pin className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  </span>
                ) : null}

                {card.recurrence !== null ? (
                  <span
                    title="Recurring card"
                    aria-label="Recurring card"
                    className="inline-flex items-center rounded-md bg-indigo-50 px-2 py-0.5 font-medium text-indigo-800"
                  >
                    ↻ Recurring
                  </span>
                ) : null}

                {card.recurrence !== null ? (
                  <span className="font-medium text-slate-500">
                    {describeRecurrence(card.recurrence)}
                  </span>
                ) : null}

                {showArchivedBadge && card.archived ? (
                  <span className="inline-flex items-center rounded-md bg-slate-200 px-2 py-0.5 font-medium text-slate-700">
                    Archived
                  </span>
                ) : null}

                {card.tags.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center rounded-md bg-sky-50 px-2 py-0.5 font-medium text-sky-800"
                  >
                    #{tag}
                  </span>
                ))}
              </div>

              {card.assignedUserIds.length > 0 ? (
                <div className="flex shrink-0 items-center -space-x-1">
                  {card.assignedUserIds.map((userId) => {
                    const member = usersById.get(userId);
                    const label = member ? member.displayName : userId;
                    const initials = member ? getUserInitials(member.displayName) : '??';
                    return (
                      <span
                        key={userId}
                        title={label}
                        aria-label={`Assigned to ${label}`}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-full border border-white bg-slate-800 text-[10px] font-semibold text-white"
                      >
                        {initials}
                      </span>
                    );
                  })}
                </div>
              ) : null}
            </div>
          </div>
        </Link>
      </div>
      {extra}
    </Root>
  );
});
