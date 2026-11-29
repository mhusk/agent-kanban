import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isCardDeferred, type Card, type CardStatus, type User } from '@agent-kanban/shared';
import { useLocation } from 'react-router-dom';
import { BulkActionBar, SelectModeButton } from '../components/BulkActionBar.js';
import { CardRow, cardRowSelection } from '../components/CardRow.js';
import { CardSearchField, FilterBar } from '../components/FilterBar.js';
import { KanbanBoardDnd } from '../components/KanbanBoardDnd.js';
import { ColumnCardComposer, KanbanColumn } from '../components/KanbanColumn.js';
import { QuickAddModal } from '../components/QuickAddModal.js';
import { useOpenQuickEdit } from '../components/ShortcutChrome.js';
import { useToast } from '../components/ToastProvider.js';
import { cardSelectionContextKey, useCardSelection } from '../hooks/useCardSelection.js';
import { invalidateCardsAndTags, type PersonFilterValue } from '../hooks/useFilteredCards.js';
import { useKanbanKeyboardNav } from '../hooks/useKanbanKeyboardNav.js';
import { useRegisterListCursor } from '../hooks/useListKeyboardNav.js';
import {
  bulkCompleteCards,
  bulkUpdateCards,
  createCard,
  createIdempotencyKey,
  fetchCards,
  fetchHouseholdUsers,
  isApiError,
  searchCards,
  updateCardDeferUntil,
} from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import { readBackgroundLocation } from '../lib/boardNavigation.js';
import {
  adjacentStatusColumn,
  columnDropUpdates,
  type KanbanColumnId,
  type KanbanColumnSlice,
} from '../lib/kanbanBoard.js';
import { formatSnoozeChips } from '../lib/scheduleUi.js';
import { completeMessage, completeUndoUpdates, resolveActionCards } from '../lib/shortcuts.js';
import { cardMatchesSelectedTag, collectAvailableTags } from '../lib/tagPicker.js';

const TOP_TODO_LIMIT = 5;

interface MoreOptionsDraft {
  title: string;
  status: CardStatus;
  tags: string[];
}

export function splitPinnedTopFive(cards: readonly Card[]): {
  above: Card[];
  remaining: Card[];
} {
  const pinned = cards.filter((card) => card.pinned);
  const unpinned = cards.filter((card) => !card.pinned);
  return {
    above: [...pinned, ...unpinned.slice(0, TOP_TODO_LIMIT)],
    remaining: unpinned.slice(TOP_TODO_LIMIT),
  };
}

function compareTodo(left: Card, right: Card): number {
  if (left.pinned !== right.pinned) {
    return left.pinned ? -1 : 1;
  }
  if (
    left.priorityScore !== null &&
    right.priorityScore !== null &&
    left.priorityScore !== right.priorityScore
  ) {
    return right.priorityScore - left.priorityScore;
  }
  if (left.priorityScore !== null && right.priorityScore === null) {
    return -1;
  }
  if (left.priorityScore === null && right.priorityScore !== null) {
    return 1;
  }
  return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
}

function compareUpdatedDesc(left: Card, right: Card): number {
  return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function KanbanBoardPage({ user }: { user: User }) {
  const location = useLocation();
  const background = readBackgroundLocation(location.state);
  const linkState = { backgroundLocation: background ?? location };
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const showToast = useToast();
  const openQuickEdit = useOpenQuickEdit();
  const moveBusyRef = useRef(false);
  const [searchText, setSearchText] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [personFilter, setPersonFilter] = useState<PersonFilterValue>('all');
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [includeArchivedDone, setIncludeArchivedDone] = useState(false);
  const [showRemainingTodos, setShowRemainingTodos] = useState(false);
  const [moreOptions, setMoreOptions] = useState<MoreOptionsDraft | null>(null);
  const [wakingId, setWakingId] = useState<string | null>(null);
  const searchSlot = useDesktopSearchSlot();
  const scrollerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const node = scrollerRef.current;
    if (!node) {
      return;
    }
    const remember = () => {
      if (node.scrollLeft > 0) {
        node.dataset.boardScroll = String(node.scrollLeft);
      }
    };
    remember();
    node.addEventListener('scroll', remember);
    return () => {
      node.removeEventListener('scroll', remember);
    };
  }, []);

  useEffect(() => {
    const trimmed = searchText.trim();
    if (trimmed.length === 0) {
      setDebouncedSearch('');
      return;
    }
    const timer = window.setTimeout(() => setDebouncedSearch(trimmed), 200);
    return () => window.clearTimeout(timer);
  }, [searchText]);

  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: ({ signal }) => fetchHouseholdUsers(getAccessToken, signal),
    staleTime: 60_000,
  });

  const cardsQuery = useQuery({
    queryKey: ['cards', 'board', { q: debouncedSearch, includeArchivedDone }],
    queryFn: async ({ signal }) => {
      if (debouncedSearch.length > 0) {
        return searchCards(
          getAccessToken,
          debouncedSearch,
          includeArchivedDone ? 'all' : 'false',
          signal,
        );
      }
      const active = await fetchCards(
        getAccessToken,
        { archived: 'false', includeDeferred: 'true', sort: 'priority' },
        signal,
      );
      if (!includeArchivedDone) {
        return active;
      }
      const archived = await fetchCards(
        getAccessToken,
        { archived: 'true', includeDeferred: 'false', sort: 'updated' },
        signal,
      );
      return [...active, ...archived];
    },
  });

  const users = useMemo(() => usersQuery.data ?? [], [usersQuery.data]);
  const usersById = useMemo(() => new Map(users.map((member) => [member.id, member])), [users]);
  const now = useMemo(() => new Date(), [cardsQuery.dataUpdatedAt]);
  const timeZone = browserTimeZone();

  const filtered = useMemo(() => {
    const cards = (cardsQuery.data ?? []).filter((card) => {
      if (card.archived && !(includeArchivedDone && card.status === 'done')) {
        return false;
      }
      if (!cardMatchesSelectedTag(card.tags, selectedTag)) {
        return false;
      }
      if (personFilter === 'me') {
        return card.assignedUserIds.includes(user.id);
      }
      if (personFilter !== 'all') {
        return card.assignedUserIds.includes(personFilter);
      }
      return true;
    });
    const snoozed: Card[] = [];
    const todo: Card[] = [];
    const doing: Card[] = [];
    const blocked: Card[] = [];
    const done: Card[] = [];
    for (const card of cards) {
      if (isCardDeferred(card, now)) {
        snoozed.push(card);
        continue;
      }
      switch (card.status) {
        case 'todo':
          todo.push(card);
          break;
        case 'doing':
          doing.push(card);
          break;
        case 'blocked':
          blocked.push(card);
          break;
        case 'done':
          done.push(card);
          break;
        default: {
          const neverStatus: never = card.status;
          throw new Error(`Unexpected card status: ${String(neverStatus)}`);
        }
      }
    }
    todo.sort(compareTodo);
    doing.sort(compareUpdatedDesc);
    blocked.sort(compareUpdatedDesc);
    done.sort(compareUpdatedDesc);
    snoozed.sort(compareUpdatedDesc);
    return { todo, doing, blocked, done, snoozed };
  }, [cardsQuery.data, includeArchivedDone, now, personFilter, selectedTag, user.id]);

  const availableTags = useMemo(
    () => collectAvailableTags(cardsQuery.data ?? []),
    [cardsQuery.data],
  );
  const todoSplit = useMemo(() => splitPinnedTopFive(filtered.todo), [filtered.todo]);
  const visibleTodo = showRemainingTodos
    ? [...todoSplit.above, ...todoSplit.remaining]
    : todoSplit.above;
  const visibleCards = [
    ...visibleTodo,
    ...filtered.doing,
    ...filtered.blocked,
    ...filtered.done,
    ...(showSnoozed ? filtered.snoozed : []),
  ];
  const orderedIds = visibleCards.map((card) => card.id);
  const kanbanColumns = useMemo<KanbanColumnSlice[]>(() => {
    const columns: KanbanColumnSlice[] = [
      { id: 'todo', cardIds: visibleTodo.map((card) => card.id) },
      { id: 'doing', cardIds: filtered.doing.map((card) => card.id) },
      { id: 'blocked', cardIds: filtered.blocked.map((card) => card.id) },
      { id: 'done', cardIds: filtered.done.map((card) => card.id) },
    ];
    if (showSnoozed) {
      columns.push({ id: 'snoozed', cardIds: filtered.snoozed.map((card) => card.id) });
    }
    return columns;
  }, [filtered.blocked, filtered.doing, filtered.done, filtered.snoozed, showSnoozed, visibleTodo]);
  const selection = useCardSelection(
    orderedIds,
    cardSelectionContextKey(['board', searchText, selectedTag, personFilter, showSnoozed]),
  );
  const { focusedCardId } = useRegisterListCursor({
    orderedIds,
    cards: visibleCards,
    selectedIds: selection.selectedIds,
    toggleCard: selection.toggleCard,
    clearSelection: selection.clearSelection,
  });

  const selectedCards = selection.selectedIds.flatMap((id) => {
    const card = visibleCards.find((candidate) => candidate.id === id);
    return card ? [card] : [];
  });

  const createMutation = useMutation({
    mutationFn: async (input: { title: string; status: CardStatus }) => {
      const awareUserIds = users
        .filter((member) => member.id !== user.id)
        .map((member) => member.id);
      return createCard(
        getAccessToken,
        {
          title: input.title,
          status: input.status,
          assignedUserIds: [user.id],
          awareUserIds,
          ...(selectedTag !== null ? { tags: [selectedTag] } : {}),
        },
        createIdempotencyKey(`kanban-${input.status}`),
      );
    },
    onSuccess: async () => {
      await invalidateCardsAndTags(queryClient);
    },
  });

  const wake = async (card: Card) => {
    setWakingId(card.id);
    try {
      await updateCardDeferUntil(getAccessToken, card.id, null, card.updatedAt);
      await invalidateCardsAndTags(queryClient);
    } finally {
      setWakingId(null);
    }
  };

  const selectionFor = (cardId: string) => cardRowSelection(selection, cardId);

  const composerFor = (status: 'todo' | 'doing' | 'blocked', label: string) => (
    <ColumnCardComposer
      columnLabel={label}
      pending={createMutation.isPending}
      onCreate={async (title) => {
        await createMutation.mutateAsync({ title, status });
      }}
      onMoreOptions={(draftTitle) => {
        setMoreOptions({
          title: draftTitle,
          status,
          tags: selectedTag === null ? [] : [selectedTag],
        });
      }}
    />
  );

  const applyDrop = async (
    dropped: readonly Card[],
    target: KanbanColumnId,
    origin: KanbanColumnId,
  ) => {
    if (moveBusyRef.current || dropped.length === 0 || target === origin) {
      return;
    }
    if (target === 'snoozed') {
      window.setTimeout(() => {
        openQuickEdit('snooze', dropped);
      }, 50);
      return;
    }
    moveBusyRef.current = true;
    try {
      if (target === 'done') {
        const result = await bulkCompleteCards(
          getAccessToken,
          { cardIds: dropped.map((card) => card.id) },
          createIdempotencyKey('kanban-complete'),
        );
        const undoUpdates = completeUndoUpdates(dropped, result.recurringResetCardIds);
        moveBusyRef.current = false;
        await invalidateCardsAndTags(queryClient);
        showToast({
          message: completeMessage(dropped, result.recurringResetCardIds),
          ...(undoUpdates.length > 0
            ? {
                undo: async () => {
                  await bulkUpdateCards(
                    getAccessToken,
                    { updates: undoUpdates },
                    createIdempotencyKey('kanban-complete-undo'),
                  );
                  await invalidateCardsAndTags(queryClient);
                },
              }
            : {}),
        });
        return;
      }
      const updates = columnDropUpdates(dropped, target, new Date());
      if (updates.length === 0) {
        return;
      }
      await bulkUpdateCards(getAccessToken, { updates }, createIdempotencyKey('kanban-move'));
      moveBusyRef.current = false;
      await invalidateCardsAndTags(queryClient);
    } catch (error) {
      showToast({
        message:
          isApiError(error) || error instanceof Error ? error.message : 'Unable to move the cards.',
      });
    } finally {
      moveBusyRef.current = false;
    }
  };

  const moveCards = (direction: 'left' | 'right') => {
    const cards = resolveActionCards({
      listCards: visibleCards,
      selectedIds: selection.selectedIds,
      focusedCardId,
      detailCard: null,
    });
    const anchor = cards.find((card) => card.id === focusedCardId) ?? cards[0];
    if (!anchor) {
      return;
    }
    const target = adjacentStatusColumn(anchor.status, direction);
    if (!target) {
      return;
    }
    const origin: KanbanColumnId = isCardDeferred(anchor, new Date()) ? 'snoozed' : anchor.status;
    void applyDrop(cards, target, origin);
  };

  useKanbanKeyboardNav({ columns: kanbanColumns, moveCards });

  const searchField = <CardSearchField searchText={searchText} onSearchChange={setSearchText} />;

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3">
      {searchSlot ? createPortal(searchField, searchSlot) : null}
      <div className="shrink-0 space-y-2">
        <div className="flex items-center justify-between gap-3">
          <h1 id="main-content" tabIndex={-1} className="text-2xl font-semibold tracking-tight">
            Board
          </h1>
          <div className="flex items-center gap-2">
            <button
              type="button"
              aria-pressed={showSnoozed}
              onClick={() => setShowSnoozed((current) => !current)}
              className={`min-h-11 rounded-xl border px-3 text-sm font-medium ${
                showSnoozed
                  ? 'border-slate-900 bg-slate-900 text-white'
                  : 'border-slate-300 bg-white text-slate-800'
              }`}
            >
              Show Snoozed
            </button>
            <SelectModeButton pressed={selection.selectMode} onClick={selection.toggleSelectMode} />
          </div>
        </div>
        <FilterBar
          searchText={searchText}
          onSearchChange={setSearchText}
          personFilter={personFilter}
          onPersonFilterChange={setPersonFilter}
          selectedTag={selectedTag}
          onTagChange={setSelectedTag}
          availableTags={availableTags}
          users={users}
          currentUserId={user.id}
          showSearch={searchSlot === null}
        />
      </div>

      {cardsQuery.isError ? (
        <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-800">
          Unable to load the board.
          <button
            type="button"
            className="ml-2 underline"
            onClick={() => void cardsQuery.refetch()}
          >
            Retry
          </button>
        </p>
      ) : null}

      <KanbanBoardDnd
        cards={visibleCards}
        selectedIds={selection.selectedIds}
        onDrop={(dropped, target, origin) => {
          void applyDrop(dropped, target, origin);
        }}
      >
        <div
          ref={scrollerRef}
          data-kanban-scroll
          className="flex min-h-0 flex-1 gap-4 overflow-x-auto"
        >
          <KanbanColumn
            columnId="todo"
            title="To-Do"
            cards={filtered.todo}
            usersById={usersById}
            selectionFor={selectionFor}
            linkState={linkState}
            composer={composerFor('todo', 'To-Do')}
            body={
              <TodoColumnBody
                above={todoSplit.above}
                remaining={todoSplit.remaining}
                expanded={showRemainingTodos}
                onToggleExpanded={() => setShowRemainingTodos((current) => !current)}
                usersById={usersById}
                selectionFor={selectionFor}
                linkState={linkState}
              />
            }
          />
          <KanbanColumn
            columnId="doing"
            title="Doing"
            cards={filtered.doing}
            usersById={usersById}
            selectionFor={selectionFor}
            linkState={linkState}
            composer={composerFor('doing', 'Doing')}
          />
          <KanbanColumn
            columnId="blocked"
            title="Blocked"
            cards={filtered.blocked}
            usersById={usersById}
            selectionFor={selectionFor}
            linkState={linkState}
            composer={composerFor('blocked', 'Blocked')}
          />
          <KanbanColumn
            columnId="done"
            title="Done"
            cards={filtered.done}
            usersById={usersById}
            selectionFor={selectionFor}
            linkState={linkState}
            headerExtra={
              <label className="flex items-center gap-1 text-xs font-medium text-slate-700">
                <input
                  type="checkbox"
                  checked={includeArchivedDone}
                  onChange={(event) => setIncludeArchivedDone(event.target.checked)}
                />
                Include archived
              </label>
            }
          />
          {showSnoozed ? (
            <KanbanColumn
              columnId="snoozed"
              title="Snoozed"
              cards={filtered.snoozed}
              usersById={usersById}
              selectionFor={selectionFor}
              linkState={linkState}
              renderExtra={(card) => {
                if (card.deferUntil === null) {
                  return null;
                }
                const chips = formatSnoozeChips(card.deferUntil, timeZone, now);
                return (
                  <div className="mt-2 flex items-center justify-between gap-2 text-xs text-slate-600">
                    <span>
                      {chips.wakesLabel}
                      <span className="mx-1">·</span>
                      {chips.snoozedLabel}
                    </span>
                    <button
                      type="button"
                      disabled={wakingId === card.id}
                      onClick={() => void wake(card)}
                      className="min-h-11 rounded-lg px-2 font-semibold text-slate-900 underline disabled:opacity-60"
                    >
                      {wakingId === card.id ? 'Waking…' : 'Wake now'}
                    </button>
                  </div>
                );
              }}
            />
          ) : null}
        </div>
      </KanbanBoardDnd>

      <BulkActionBar
        selectedCards={selectedCards}
        orderedCount={orderedIds.length}
        onSelectAll={selection.selectAllVisible}
        onClear={selection.clearSelection}
      />

      {moreOptions ? (
        <QuickAddModal
          open
          onClose={() => setMoreOptions(null)}
          currentUser={user}
          users={users}
          initialTitle={moreOptions.title}
          initialStatus={moreOptions.status}
          initialTags={moreOptions.tags}
        />
      ) : null}
    </section>
  );
}

function useDesktopSearchSlot(): HTMLElement | null {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setSlot(document.getElementById('desktop-search-slot'));
  }, []);
  return slot;
}

function TodoColumnBody({
  above,
  remaining,
  expanded,
  onToggleExpanded,
  usersById,
  selectionFor,
  linkState,
}: {
  above: readonly Card[];
  remaining: readonly Card[];
  expanded: boolean;
  onToggleExpanded: () => void;
  usersById: ReadonlyMap<string, User>;
  selectionFor: (cardId: string) => ReturnType<typeof cardRowSelection>;
  linkState: unknown;
}) {
  if (above.length === 0 && remaining.length === 0) {
    return <p className="px-1 py-4 text-center text-xs text-slate-500">No cards</p>;
  }
  return (
    <div className="space-y-2">
      {above.length > 0 ? (
        <ul className="space-y-2">
          {above.map((card) => (
            <CardRow
              key={card.id}
              card={card}
              usersById={usersById}
              selection={selectionFor(card.id)}
              linkState={linkState}
            />
          ))}
        </ul>
      ) : null}
      <div className="flex items-center gap-2 py-1 text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
        <span className="h-px flex-1 bg-slate-300" />
        Top 5
        <span className="h-px flex-1 bg-slate-300" />
      </div>
      {remaining.length > 0 ? (
        <>
          <button
            type="button"
            aria-expanded={expanded}
            onClick={onToggleExpanded}
            className="min-h-11 w-full rounded-xl text-sm font-medium text-slate-700 hover:bg-white"
          >
            {expanded ? `Hide ${remaining.length} more` : `Show ${remaining.length} more`}
          </button>
          {expanded ? (
            <ul className="space-y-2">
              {remaining.map((card) => (
                <CardRow
                  key={card.id}
                  card={card}
                  usersById={usersById}
                  selection={selectionFor(card.id)}
                  linkState={linkState}
                />
              ))}
            </ul>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
