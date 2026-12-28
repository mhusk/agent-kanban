import { useState, type MouseEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isCardDeferred, type Card } from '@agent-kanban/shared';
import { Link, useLocation, useNavigate, type Location } from 'react-router-dom';
import { BulkActionBar, SelectModeButton } from '../components/BulkActionBar.js';
import { CardSelectionCheckbox } from '../components/CardRow.js';
import {
  cardSelectionContextKey,
  useCardSelection,
  type ListSelection,
} from '../hooks/useCardSelection.js';
import {
  useCardCursor,
  useFocusedCardId,
  useListKeyboardNav,
  useRegisterListCursor,
} from '../hooks/useListKeyboardNav.js';
import { invalidateCardsAndTags } from '../hooks/useFilteredCards.js';
import {
  completeCard,
  fetchRecurringSchedule,
  updateCardDeferUntil,
  type RecurringSchedule,
  type RecurringScheduleEntry,
} from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import {
  buildUpcomingTimeline,
  formatLastCompletedSummary,
  formatLeadDaysSummary,
  formatScheduleCadence,
  formatScheduleInstant,
  groupUpcomingTimeline,
  type UpcomingTimelineItem,
} from '../lib/scheduleUi.js';

type ScheduleMode = 'upcoming' | 'all';

const HORIZON_DAYS = 60;

function orderedScheduleCards(schedule: RecurringSchedule, mode: ScheduleMode): Card[] {
  if (mode === 'all') {
    return schedule.recurring.map((entry) => entry.card);
  }
  const groups = groupUpcomingTimeline(
    buildUpcomingTimeline(schedule, new Date(schedule.generatedAt)),
  );
  const seen = new Set<string>();
  const cards: Card[] = [];
  for (const group of groups) {
    for (const item of group.items) {
      if (seen.has(item.card.id)) {
        continue;
      }
      seen.add(item.card.id);
      cards.push(item.card);
    }
  }
  return cards;
}

function isSelectionTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    Boolean(target.closest('a, button, input, textarea, select, [data-card-selection]'))
  );
}

function useScheduleCardNavigation(embedded: boolean, onClose?: () => void) {
  const location = useLocation();
  const navigate = useNavigate();
  const openCard = (cardId: string) => {
    if (embedded) {
      onClose?.();
    }
    navigate(scheduleCardPath(cardId, location), scheduleCardNavigateOptions(location, embedded));
  };
  const link = (cardId: string) => ({
    to: scheduleCardPath(cardId, location),
    ...scheduleCardNavigateOptions(location, embedded),
  });
  return { openCard, link };
}

function scheduleCardPath(cardId: string, location: Location) {
  return { pathname: `/cards/${cardId}`, search: location.search };
}

function scheduleCardNavigateOptions(location: Location, embedded: boolean) {
  return embedded ? { state: { backgroundLocation: location } } : {};
}

function onScheduleCardClick(
  event: MouseEvent<HTMLElement>,
  cardId: string,
  selection: ListSelection | null,
  openCard: (cardId: string) => void,
): void {
  if (isSelectionTarget(event.target)) {
    return;
  }
  if (selection !== null && (selection.selectMode || event.shiftKey)) {
    selection.toggleCard(cardId, event.shiftKey);
    return;
  }
  openCard(cardId);
}

export function SchedulePage({
  embedded = false,
  onClose,
}: {
  embedded?: boolean;
  onClose?: () => void;
}) {
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<ScheduleMode>('upcoming');
  const [message, setMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const scheduleQuery = useQuery({
    queryKey: ['schedule', HORIZON_DAYS],
    queryFn: ({ signal }) => fetchRecurringSchedule(getAccessToken, HORIZON_DAYS, signal),
  });

  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['schedule'] }),
      invalidateCardsAndTags(queryClient),
    ]);
  };

  const wakeMutation = useMutation({
    mutationFn: (card: Card) => updateCardDeferUntil(getAccessToken, card.id, null, card.updatedAt),
    onSuccess: async (card) => {
      setActionError(null);
      setMessage(`Woke "${card.title}". It is back on To-Do.`);
      await refresh();
    },
    onError: (err: unknown) => {
      setMessage(null);
      setActionError(err instanceof Error ? err.message : 'Unable to wake this card.');
    },
  });

  const completeMutation = useMutation({
    mutationFn: (card: Card) =>
      completeCard(getAccessToken, card.id, { ifUpdatedAt: card.updatedAt }),
    onSuccess: async (result) => {
      setActionError(null);
      setMessage(
        result.recurringReset
          ? `Completed "${result.card.title}" and reset the next occurrence.`
          : `Completed "${result.card.title}".`,
      );
      await refresh();
    },
    onError: (err: unknown) => {
      setMessage(null);
      setActionError(err instanceof Error ? err.message : 'Unable to complete this card.');
    },
  });

  const schedule = scheduleQuery.data;
  const orderedCards = schedule ? orderedScheduleCards(schedule, mode) : [];
  const orderedIds = orderedCards.map((card) => card.id);
  const selection = useCardSelection(orderedIds, cardSelectionContextKey(['schedule', mode]));
  const cardsById = new Map(orderedCards.map((card) => [card.id, card]));
  const selectedCards = selection.selectedIds.flatMap((id) => {
    const card = cardsById.get(id);
    return card ? [card] : [];
  });
  useRegisterListCursor({
    orderedIds,
    cards: orderedCards,
    selectedIds: selection.selectedIds,
    toggleCard: selection.toggleCard,
    clearSelection: selection.clearSelection,
  });

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <h1
            id={embedded ? 'schedule-dialog-title' : 'main-content'}
            tabIndex={-1}
            className="text-2xl font-semibold tracking-tight"
          >
            Schedule
          </h1>
          {schedule ? (
            <span className="rounded-full bg-slate-200 px-2.5 py-0.5 text-xs font-semibold text-slate-700 tabular-nums">
              {schedule.recurring.length}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <SelectModeButton pressed={selection.selectMode} onClick={selection.toggleSelectMode} />
          {onClose ? (
            <button
              type="button"
              onClick={onClose}
              className="min-h-11 shrink-0 rounded-xl border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-100"
            >
              Close
            </button>
          ) : null}
        </div>
      </div>

      <div
        role="group"
        aria-label="Schedule view"
        className="grid grid-cols-2 gap-1 rounded-2xl bg-slate-200 p-1"
      >
        <ModeButton
          pressed={mode === 'upcoming'}
          onClick={() => setMode('upcoming')}
          label="Upcoming"
        />
        <ModeButton pressed={mode === 'all'} onClick={() => setMode('all')} label="All Recurring" />
      </div>

      {message ? (
        <p
          role="status"
          className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
        >
          {message}
        </p>
      ) : null}

      {actionError ? (
        <p
          role="alert"
          className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
        >
          {actionError}
        </p>
      ) : null}

      {scheduleQuery.isLoading ? (
        <div className="space-y-2.5" aria-busy="true" aria-label="Loading schedule">
          <div className="h-20 animate-pulse rounded-2xl border border-slate-200 bg-white" />
          <div className="h-20 animate-pulse rounded-2xl border border-slate-200 bg-white" />
        </div>
      ) : scheduleQuery.error ? (
        <div role="alert" className="rounded-2xl border border-rose-200 bg-white p-4 text-sm">
          <p className="font-medium text-rose-800">
            {scheduleQuery.error instanceof Error
              ? scheduleQuery.error.message
              : 'Unable to load the schedule.'}
          </p>
          <button
            type="button"
            onClick={() => {
              void scheduleQuery.refetch();
            }}
            className="mt-3 min-h-11 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
          >
            Retry
          </button>
        </div>
      ) : schedule ? (
        mode === 'upcoming' ? (
          <UpcomingTimeline
            schedule={schedule}
            selection={selection}
            embedded={embedded}
            onClose={onClose}
            wakingCardId={wakeMutation.isPending ? (wakeMutation.variables?.id ?? null) : null}
            onWake={(card) => wakeMutation.mutate(card)}
          />
        ) : (
          <AllRecurringList
            schedule={schedule}
            selection={selection}
            embedded={embedded}
            onClose={onClose}
            wakingCardId={wakeMutation.isPending ? (wakeMutation.variables?.id ?? null) : null}
            completingCardId={
              completeMutation.isPending ? (completeMutation.variables?.id ?? null) : null
            }
            onWake={(card) => wakeMutation.mutate(card)}
            onComplete={(card) => completeMutation.mutate(card)}
          />
        )
      ) : null}
      <BulkActionBar
        selectedCards={selectedCards}
        orderedCount={orderedIds.length}
        onSelectAll={selection.selectAllVisible}
        onClear={selection.clearSelection}
      />
    </section>
  );
}

function ModeButton({
  pressed,
  onClick,
  label,
}: {
  pressed: boolean;
  onClick: () => void;
  label: string;
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={[
        'min-h-11 rounded-xl px-3 text-sm font-semibold transition',
        pressed ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900',
      ].join(' ')}
    >
      {label}
    </button>
  );
}

function UpcomingTimeline({
  schedule,
  selection,
  embedded,
  onClose,
  wakingCardId,
  onWake,
}: {
  schedule: RecurringSchedule;
  selection: ListSelection;
  embedded: boolean;
  onClose?: () => void;
  wakingCardId: string | null;
  onWake: (card: Card) => void;
}) {
  const { hoverCard } = useListKeyboardNav();
  const focusedCardId = useFocusedCardId();
  const [pointerKey, setPointerKey] = useState<string | null>(null);
  const groups = groupUpcomingTimeline(
    buildUpcomingTimeline(schedule, new Date(schedule.generatedAt)),
  );
  const primaryKeyByCard = new Map<string, string>();
  for (const group of groups) {
    for (const item of group.items) {
      if (item.kind !== 'occurrence' && !primaryKeyByCard.has(item.card.id)) {
        primaryKeyByCard.set(item.card.id, item.key);
      }
    }
  }

  if (groups.length === 0) {
    return (
      <p className="rounded-2xl border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-600">
        Nothing upcoming. Recurring cards, snoozed tasks, follow-ups, and check-backs will show up
        here.
      </p>
    );
  }

  return (
    <div className="space-y-5">
      {groups.map((group) => (
        <section key={group.id} aria-labelledby={`schedule-${group.id}`} className="space-y-2">
          <h2 id={`schedule-${group.id}`} className="text-sm font-semibold text-slate-700">
            {group.title}
          </h2>
          <ul className="space-y-1.5">
            {group.items.map((item) => {
              const primaryKey = primaryKeyByCard.get(item.card.id) ?? null;
              const highlighted =
                pointerKey === item.key ||
                (pointerKey === null && focusedCardId === item.card.id && primaryKey === item.key);
              return (
                <TimelineRow
                  key={item.key}
                  item={item}
                  timeZone={schedule.timezone}
                  selection={selection}
                  embedded={embedded}
                  onClose={onClose}
                  waking={wakingCardId === item.card.id}
                  highlighted={highlighted}
                  primary={primaryKey === item.key}
                  onHover={() => {
                    setPointerKey(item.key);
                    hoverCard(item.card.id);
                  }}
                  onHoverEnd={() => {
                    setPointerKey((current) => (current === item.key ? null : current));
                  }}
                  onWake={onWake}
                />
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

function TimelineRow({
  item,
  timeZone,
  selection,
  embedded,
  onClose,
  waking,
  highlighted,
  primary,
  onHover,
  onHoverEnd,
  onWake,
}: {
  item: UpcomingTimelineItem;
  timeZone: string;
  selection: ListSelection;
  embedded: boolean;
  onClose?: () => void;
  waking: boolean;
  highlighted: boolean;
  primary: boolean;
  onHover: () => void;
  onHoverEnd: () => void;
  onWake: (card: Card) => void;
}) {
  const { link, openCard } = useScheduleCardNavigation(embedded, onClose);
  const whenLabel =
    item.kind === 'snoozed'
      ? `Wakes ${formatScheduleInstant(item.whenIso, timeZone, false)}`
      : item.kind === 'follow_up'
        ? `Follow up ${formatScheduleInstant(item.whenIso, timeZone, false)}`
        : item.kind === 'check_back'
          ? `Check back ${formatScheduleInstant(item.whenIso, timeZone, false)}`
          : formatScheduleInstant(item.whenIso, timeZone, item.dateOnly);
  const cadenceLabel = formatScheduleCadence(item.card.recurrence);
  const selected = selection.isSelected(item.card.id);
  const highlightClass = highlighted ? 'ring-2 ring-sky-600 ring-offset-2' : '';

  if (item.kind === 'occurrence') {
    return (
      <li
        data-schedule-occurrence
        data-schedule-row={item.key}
        data-list-cursor={highlighted ? 'true' : undefined}
        data-row-highlight={highlighted ? 'true' : 'false'}
        className={[
          'flex min-w-0 cursor-pointer items-baseline gap-2 rounded-lg px-2 py-1 text-xs text-slate-500',
          highlightClass,
        ].join(' ')}
        onMouseEnter={onHover}
        onMouseLeave={onHoverEnd}
        onClick={(event) => onScheduleCardClick(event, item.card.id, null, openCard)}
      >
        <Link
          {...link(item.card.id)}
          onClick={() => {
            if (embedded) {
              onClose?.();
            }
          }}
          className="shrink-0 font-medium text-slate-600 hover:text-sky-800"
        >
          {whenLabel}
        </Link>
        {cadenceLabel ? <span>{cadenceLabel}</span> : null}
      </li>
    );
  }

  return (
    <li
      data-schedule-primary
      data-schedule-row={item.key}
      data-card-row={primary ? item.card.id : undefined}
      data-list-cursor={highlighted ? 'true' : undefined}
      data-row-highlight={highlighted ? 'true' : 'false'}
      className={[
        'group min-w-0 cursor-pointer rounded-2xl border bg-white p-4 shadow-xs',
        selected ? 'border-sky-600' : 'border-slate-200',
        highlightClass,
      ].join(' ')}
      onMouseEnter={onHover}
      onMouseLeave={onHoverEnd}
      onClick={(event) => onScheduleCardClick(event, item.card.id, selection, openCard)}
    >
      <div className="flex min-w-0 items-start gap-2">
        <CardSelectionCheckbox
          title={item.card.title}
          selected={selected}
          reveal={selection.selectMode || selection.selectedCount > 0}
          onToggle={(shiftKey) => selection.toggleCard(item.card.id, shiftKey)}
        />
        <div className="flex min-w-0 flex-1 items-start justify-between gap-2">
          <Link
            {...link(item.card.id)}
            onMouseDown={(event) => {
              if (!selection.selectMode && !event.shiftKey) {
                return;
              }
              event.preventDefault();
            }}
            onClick={(event) => {
              if (selection.selectMode || event.shiftKey) {
                event.preventDefault();
                event.stopPropagation();
                selection.toggleCard(item.card.id, event.shiftKey);
                return;
              }
              if (embedded) {
                onClose?.();
              }
            }}
            className="min-w-0 flex-1 text-sm font-semibold wrap-break-word text-slate-900 hover:text-sky-800"
          >
            {item.card.title}
          </Link>
        </div>
      </div>
      <p className="mt-1 text-xs text-slate-600">{whenLabel}</p>
      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
        {item.wakesLabel ? (
          <span className="inline-flex items-center rounded-md bg-sky-50 px-2 py-0.5 font-medium text-sky-800">
            {item.wakesLabel}
          </span>
        ) : null}
        {item.snoozedLabel ? (
          <span className="inline-flex items-center rounded-md bg-amber-50 px-2 py-0.5 font-medium text-amber-900">
            {item.snoozedLabel}
          </span>
        ) : null}
        {cadenceLabel ? <span className="font-medium text-slate-500">{cadenceLabel}</span> : null}
      </div>
      {item.kind === 'snoozed' ? (
        <div className="mt-3">
          <button
            type="button"
            disabled={waking}
            onClick={() => onWake(item.card)}
            className="min-h-11 rounded-xl bg-slate-900 px-4 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            {waking ? 'Waking…' : 'Wake now'}
          </button>
        </div>
      ) : null}
    </li>
  );
}

function AllRecurringList({
  schedule,
  selection,
  embedded,
  onClose,
  wakingCardId,
  completingCardId,
  onWake,
  onComplete,
}: {
  schedule: RecurringSchedule;
  selection: ListSelection;
  embedded: boolean;
  onClose?: () => void;
  wakingCardId: string | null;
  completingCardId: string | null;
  onWake: (card: Card) => void;
  onComplete: (card: Card) => void;
}) {
  if (schedule.recurring.length === 0) {
    return (
      <p className="rounded-2xl border border-dashed border-slate-300 bg-white p-6 text-center text-sm text-slate-600">
        No recurring cards yet.
      </p>
    );
  }

  const now = new Date(schedule.generatedAt);

  return (
    <ul className="space-y-2.5">
      {schedule.recurring.map((entry) => (
        <RecurringMasterRow
          key={entry.card.id}
          entry={entry}
          timeZone={schedule.timezone}
          now={now}
          selection={selection}
          embedded={embedded}
          onClose={onClose}
          waking={wakingCardId === entry.card.id}
          completing={completingCardId === entry.card.id}
          onWake={onWake}
          onComplete={onComplete}
        />
      ))}
    </ul>
  );
}

function RecurringMasterRow({
  entry,
  timeZone,
  now,
  selection,
  embedded,
  onClose,
  waking,
  completing,
  onWake,
  onComplete,
}: {
  entry: RecurringScheduleEntry;
  timeZone: string;
  now: Date;
  selection: ListSelection;
  embedded: boolean;
  onClose?: () => void;
  waking: boolean;
  completing: boolean;
  onWake: (card: Card) => void;
  onComplete: (card: Card) => void;
}) {
  const { link, openCard } = useScheduleCardNavigation(embedded, onClose);
  const nextDue = entry.card.due ?? entry.nextOccurrences[0] ?? null;
  const deferred = isCardDeferred(entry.card, now);
  const cadenceLabel = formatScheduleCadence(entry.card.recurrence);

  const selected = selection.isSelected(entry.card.id);
  const cursor = useCardCursor(entry.card.id);

  return (
    <li
      {...cursor.rowProps}
      className={[
        'group min-w-0 cursor-pointer rounded-2xl border bg-white p-4 shadow-xs',
        selected ? 'border-sky-600' : 'border-slate-200',
        cursor.focused ? 'ring-2 ring-sky-600 ring-offset-2' : '',
      ].join(' ')}
      onClick={(event) => onScheduleCardClick(event, entry.card.id, selection, openCard)}
    >
      <div className="flex min-w-0 items-start gap-2">
        <CardSelectionCheckbox
          title={entry.card.title}
          selected={selected}
          reveal={selection.selectMode || selection.selectedCount > 0}
          onToggle={(shiftKey) => selection.toggleCard(entry.card.id, shiftKey)}
        />
        <Link
          {...link(entry.card.id)}
          onMouseDown={(event) => {
            if (!selection.selectMode && !event.shiftKey) {
              return;
            }
            event.preventDefault();
          }}
          onClick={(event) => {
            if (selection.selectMode || event.shiftKey) {
              event.preventDefault();
              event.stopPropagation();
              selection.toggleCard(entry.card.id, event.shiftKey);
              return;
            }
            if (embedded) {
              onClose?.();
            }
          }}
          className="min-w-0 flex-1 text-sm font-semibold wrap-break-word text-slate-900 hover:text-sky-800"
        >
          {entry.card.title}
        </Link>
      </div>
      <dl className="mt-2 space-y-1 text-xs text-slate-600">
        {cadenceLabel ? (
          <div>
            <dt className="sr-only">Cadence</dt>
            <dd className="font-medium text-slate-800">{cadenceLabel}</dd>
          </div>
        ) : null}
        <div>
          <dt className="sr-only">Completion</dt>
          <dd>{formatLastCompletedSummary(entry.card.lastCompletedAt, timeZone)}</dd>
        </div>
        <div>
          <dt className="inline">Next due: </dt>
          <dd className="inline">{formatScheduleInstant(nextDue, timeZone)}</dd>
        </div>
        <div>
          <dt className="sr-only">Wake-up</dt>
          <dd>
            {formatLeadDaysSummary(entry.effectiveLeadDays, entry.card.recurrence?.autoDefer)}
          </dd>
        </div>
      </dl>
      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={completing}
          onClick={() => onComplete(entry.card)}
          className="min-h-11 rounded-xl bg-emerald-700 px-4 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-60"
        >
          {completing ? 'Completing…' : 'Complete & Reset'}
        </button>
        {deferred ? (
          <button
            type="button"
            disabled={waking}
            onClick={() => onWake(entry.card)}
            className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 text-sm font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
          >
            {waking ? 'Waking…' : 'Wake now'}
          </button>
        ) : null}
      </div>
    </li>
  );
}
