import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SortableContext, type SortingStrategy } from '@dnd-kit/sortable';
import { createPortal } from 'react-dom';
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from '@tanstack/react-query';
import {
  compareOrderedColumnCards,
  compareSnoozedCards,
  compareTodoCards,
  isCardDeferred,
  type Card,
  type CardStatus,
  type User,
} from '@agent-kanban/shared';
import { ListFilter } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { BoardFilterPopover } from '../components/BoardFilterPopover.js';
import { BulkActionBar, SelectModeButton } from '../components/BulkActionBar.js';
import { type CardRowSelection } from '../components/CardRow.js';
import { CardSearchField } from '../components/FilterBar.js';
import {
  KanbanBoardDnd,
  useKanbanBoardDnd,
  type KanbanDropResult,
} from '../components/KanbanBoardDnd.js';
import {
  ColumnCardComposer,
  KanbanColumn,
  KanbanGroupFrame,
  SortableCardRow,
  idsToCards,
} from '../components/KanbanColumn.js';
import { useOpenQuickEdit } from '../components/ShortcutChrome.js';
import { useToast } from '../components/ToastProvider.js';

const QuickAddModal = lazy(() =>
  import('../components/QuickAddModal.js').then((module) => ({ default: module.QuickAddModal })),
);
import { cardSelectionContextKey, useCardSelection } from '../hooks/useCardSelection.js';
import { invalidateCardsAndTags } from '../hooks/useFilteredCards.js';
import { useKanbanKeyboardNav } from '../hooks/useKanbanKeyboardNav.js';
import { useRegisterBoardFilters, useRegisterListCursor } from '../hooks/useListKeyboardNav.js';
import {
  bulkCompleteCards,
  bulkUpdateCards,
  createCard,
  createIdempotencyKey,
  fetchCardsPage,
  fetchHouseholdUsers,
  isApiError,
  searchCardsPage,
  updateCardDeferUntil,
  type CardListPage,
  type CardSearchPage,
} from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import {
  deduplicateCardsById,
  flattenSearchPages,
  nextSearchPageParam,
} from '../lib/cardSearch.js';
import {
  boardFiltersAreActive,
  cardMatchesBoardFilters,
  computeBoardFilterCounts,
  emptyBoardFilters,
  parseBoardFiltersFromSearch,
  personFilterLabel,
  resolvePersonFilterUser,
  resolveQuickAddFilterDefaults,
  serializeBoardFiltersToSearchParams,
  type BoardFilterCounts,
  type BoardFilters,
} from '../lib/boardFilters.js';
import { readBackgroundLocation } from '../lib/boardNavigation.js';
import {
  adjacentStatusColumn,
  applyBoardCardPatches,
  buildKanbanGroups,
  buildPositionalDropUpdates,
  columnDropUpdates,
  columnForGroup,
  keyboardReorderTarget,
  type BoardCardPatch,
  type KanbanColumnId,
  type KanbanColumnSlice,
  type KanbanGroupId,
  type KanbanGroups,
} from '../lib/kanbanBoard.js';
import { formatSnoozeChips } from '../lib/scheduleUi.js';
import { completeMessage, completeUndoUpdates, resolveActionCards } from '../lib/shortcuts.js';
import { collectAvailableTags } from '../lib/tagPicker.js';

const TOP_TODO_LIMIT = 5;
const EMPTY_BOARD_FILTER_COUNTS: BoardFilterCounts = { people: {}, tags: {} };

interface MoreOptionsDraft {
  title: string;
  status: CardStatus;
  tags: string[];
  assignedUserIds: string[];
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

function compareDoneCards(left: Card, right: Card): number {
  const updatedDiff = Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
  if (updatedDiff !== 0) {
    return updatedDiff;
  }
  const createdDiff = Date.parse(right.createdAt) - Date.parse(left.createdAt);
  if (createdDiff !== 0) {
    return createdDiff;
  }
  return left.id.localeCompare(right.id);
}

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function KanbanBoardPage({
  user,
  initialIncludeArchivedDone = false,
}: {
  user: User;
  initialIncludeArchivedDone?: boolean;
}) {
  const location = useLocation();
  const navigate = useNavigate();
  const background = readBackgroundLocation(location.state);
  const filterLocation = background ?? location;
  const linkState = useMemo(() => ({ backgroundLocation: filterLocation }), [filterLocation]);
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const showToast = useToast();
  const openQuickEdit = useOpenQuickEdit();
  const moveBusyRef = useRef(false);
  const pendingDropRef = useRef<KanbanDropResult | null>(null);
  const applyPositionalDropRef = useRef<(result: KanbanDropResult) => void>(() => {});
  const finishMove = () => {
    moveBusyRef.current = false;
    const pending = pendingDropRef.current;
    pendingDropRef.current = null;
    if (pending) {
      applyPositionalDropRef.current(pending);
    }
  };
  const [searchText, setSearchText] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [filterOpen, setFilterOpen] = useState(false);
  const filters = useMemo(
    () => parseBoardFiltersFromSearch(new URLSearchParams(filterLocation.search)),
    [filterLocation.search],
  );
  const locationRef = useRef(location);
  locationRef.current = location;
  const [showSnoozed, setShowSnoozed] = useState(false);
  const [includeArchivedDone, setIncludeArchivedDone] = useState(initialIncludeArchivedDone);
  const [showRemainingTodos, setShowRemainingTodos] = useState(false);
  const [reorderAnnouncement, setReorderAnnouncement] = useState('');
  const reorderScrollIdRef = useRef<string | null>(null);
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

  const isSearching = debouncedSearch.length > 0;

  const activeCardsQuery = useInfiniteQuery({
    queryKey: ['cards', 'board', 'active'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      fetchCardsPage(
        getAccessToken,
        {
          status: 'todo,doing,blocked',
          archived: 'false',
          includeDeferred: 'true',
          sort: 'priority',
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: nextSearchPageParam,
    enabled: !isSearching,
  });

  const doneCardsQuery = useInfiniteQuery({
    queryKey: ['cards', 'board', 'done'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      fetchCardsPage(
        getAccessToken,
        {
          status: 'done',
          archived: 'false',
          sort: 'updated',
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: nextSearchPageParam,
    enabled: !isSearching,
  });

  const archivedDoneCardsQuery = useInfiniteQuery({
    queryKey: ['cards', 'board', 'archived-done'],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      fetchCardsPage(
        getAccessToken,
        {
          status: 'done',
          archived: 'true',
          includeDeferred: 'false',
          sort: 'updated',
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: nextSearchPageParam,
    enabled: !isSearching && includeArchivedDone,
  });

  const searchCardsQuery = useInfiniteQuery({
    queryKey: ['cards', 'board', 'search', { q: debouncedSearch, includeArchivedDone }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      searchCardsPage(getAccessToken, debouncedSearch, {
        archived: includeArchivedDone ? 'all' : 'false',
        cursor: pageParam,
        signal,
      }),
    getNextPageParam: nextSearchPageParam,
    enabled: isSearching,
  });

  const {
    fetchNextPage: fetchNextActivePage,
    hasNextPage: hasNextActivePage,
    isError: isActiveError,
    isFetchingNextPage: isFetchingNextActivePage,
  } = activeCardsQuery;

  useEffect(() => {
    if (!isSearching && hasNextActivePage && !isFetchingNextActivePage && !isActiveError) {
      void fetchNextActivePage();
    }
  }, [
    fetchNextActivePage,
    hasNextActivePage,
    isActiveError,
    isFetchingNextActivePage,
    isSearching,
  ]);

  const {
    fetchNextPage: fetchNextDonePage,
    hasNextPage: hasNextDonePage,
    isError: isDoneError,
    isFetchingNextPage: isFetchingNextDonePage,
  } = doneCardsQuery;

  useEffect(() => {
    if (!isSearching && hasNextDonePage && !isFetchingNextDonePage && !isDoneError) {
      void fetchNextDonePage();
    }
  }, [fetchNextDonePage, hasNextDonePage, isDoneError, isFetchingNextDonePage, isSearching]);

  const {
    fetchNextPage: fetchNextArchivedDonePage,
    hasNextPage: hasNextArchivedDonePage,
    isError: isArchivedDoneError,
    isFetchingNextPage: isFetchingNextArchivedDonePage,
  } = archivedDoneCardsQuery;

  useEffect(() => {
    if (
      !isSearching &&
      includeArchivedDone &&
      hasNextArchivedDonePage &&
      !isFetchingNextArchivedDonePage &&
      !isArchivedDoneError
    ) {
      void fetchNextArchivedDonePage();
    }
  }, [
    fetchNextArchivedDonePage,
    hasNextArchivedDonePage,
    includeArchivedDone,
    isArchivedDoneError,
    isFetchingNextArchivedDonePage,
    isSearching,
  ]);

  const {
    fetchNextPage: fetchNextSearchPage,
    hasNextPage: hasNextSearchPage,
    isError: isSearchError,
    isFetchingNextPage: isFetchingNextSearchPage,
  } = searchCardsQuery;

  useEffect(() => {
    if (isSearching && hasNextSearchPage && !isFetchingNextSearchPage && !isSearchError) {
      void fetchNextSearchPage();
    }
  }, [
    fetchNextSearchPage,
    hasNextSearchPage,
    isFetchingNextSearchPage,
    isSearchError,
    isSearching,
  ]);

  const boardCards = useMemo(() => {
    if (isSearching) {
      return flattenSearchPages(searchCardsQuery.data?.pages);
    }
    const active = flattenSearchPages(activeCardsQuery.data?.pages);
    const done = flattenSearchPages(doneCardsQuery.data?.pages);
    const archived = includeArchivedDone
      ? flattenSearchPages(archivedDoneCardsQuery.data?.pages)
      : [];
    return deduplicateCardsById([...active, ...done, ...archived]);
  }, [
    activeCardsQuery.data?.pages,
    archivedDoneCardsQuery.data?.pages,
    doneCardsQuery.data?.pages,
    includeArchivedDone,
    isSearching,
    searchCardsQuery.data?.pages,
  ]);

  const dataUpdatedAt = isSearching
    ? searchCardsQuery.dataUpdatedAt
    : Math.max(
        activeCardsQuery.dataUpdatedAt,
        doneCardsQuery.dataUpdatedAt,
        archivedDoneCardsQuery.dataUpdatedAt,
      );
  const boardHasError = isSearching
    ? searchCardsQuery.isError
    : activeCardsQuery.isError ||
      doneCardsQuery.isError ||
      (includeArchivedDone && archivedDoneCardsQuery.isError);
  const refetchBoard = () => {
    if (isSearching) {
      return searchCardsQuery.refetch();
    }
    return Promise.all([
      activeCardsQuery.refetch(),
      doneCardsQuery.refetch(),
      ...(includeArchivedDone ? [archivedDoneCardsQuery.refetch()] : []),
    ]);
  };

  const users = useMemo(() => usersQuery.data ?? [], [usersQuery.data]);
  const usersById = useMemo(() => new Map(users.map((member) => [member.id, member])), [users]);
  const now = useMemo(
    () => (dataUpdatedAt > 0 ? new Date(dataUpdatedAt) : new Date()),
    [dataUpdatedAt],
  );
  const timeZone = browserTimeZone();

  const filtered = useMemo(() => {
    const cards = boardCards.filter((card) => {
      if (card.archived && !(includeArchivedDone && card.status === 'done')) {
        return false;
      }
      if (!showSnoozed && isCardDeferred(card, now)) {
        return false;
      }
      return cardMatchesBoardFilters(card, filters, users, user.id);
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
    todo.sort(compareTodoCards);
    doing.sort(compareOrderedColumnCards);
    blocked.sort(compareOrderedColumnCards);
    done.sort(compareDoneCards);
    snoozed.sort(compareSnoozedCards);
    return { todo, doing, blocked, done, snoozed };
  }, [boardCards, filters, includeArchivedDone, now, showSnoozed, user.id, users]);

  const availableTags = useMemo(() => collectAvailableTags(boardCards), [boardCards]);
  const filtersActive = boardFiltersAreActive(filters);
  const countableCards = useMemo(() => {
    return boardCards.filter((card) => {
      if (card.archived && !(includeArchivedDone && card.status === 'done')) {
        return false;
      }
      if (!showSnoozed && isCardDeferred(card, now)) {
        return false;
      }
      return true;
    });
  }, [boardCards, includeArchivedDone, now, showSnoozed]);
  const filterCounts = useMemo(
    () =>
      filterOpen
        ? computeBoardFilterCounts(countableCards, filters, users, user.id, availableTags)
        : EMPTY_BOARD_FILTER_COUNTS,
    [availableTags, countableCards, filterOpen, filters, user.id, users],
  );
  const quickAddDefaults = useMemo(
    () => resolveQuickAddFilterDefaults(filters, users, user.id),
    [filters, user.id, users],
  );
  const personLabel = personFilterLabel(resolvePersonFilterUser(filters.person, users, user.id));
  const todoSplit = useMemo(() => splitPinnedTopFive(filtered.todo), [filtered.todo]);
  const todoExpanded = showRemainingTodos || filtersActive;
  const visibleTodo = useMemo(
    () => (todoExpanded ? [...todoSplit.above, ...todoSplit.remaining] : todoSplit.above),
    [todoExpanded, todoSplit.above, todoSplit.remaining],
  );
  const boardGroups = useMemo(
    () =>
      buildKanbanGroups({
        todo: filtered.todo,
        doing: filtered.doing,
        blocked: filtered.blocked,
        done: filtered.done,
        snoozed: showSnoozed ? filtered.snoozed : [],
        visibleTodoIds: visibleTodo.map((card) => card.id),
      }),
    [filtered, showSnoozed, visibleTodo],
  );

  useEffect(() => {
    const cardId = reorderScrollIdRef.current;
    if (!cardId) {
      return;
    }
    reorderScrollIdRef.current = null;
    document
      .querySelector(`[data-card-row="${CSS.escape(cardId)}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [boardGroups, reorderAnnouncement]);
  const visibleCards = useMemo(
    () => [
      ...visibleTodo,
      ...filtered.doing,
      ...filtered.blocked,
      ...filtered.done,
      ...(showSnoozed ? filtered.snoozed : []),
    ],
    [filtered.blocked, filtered.doing, filtered.done, filtered.snoozed, showSnoozed, visibleTodo],
  );
  const orderedIds = useMemo(() => visibleCards.map((card) => card.id), [visibleCards]);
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
    cardSelectionContextKey([
      'board',
      searchText,
      filters.person,
      filters.tags.join(','),
      showSnoozed,
    ]),
  );
  const { focusedIdRef } = useRegisterListCursor({
    orderedIds,
    cards: visibleCards,
    selectedIds: selection.selectedIds,
    toggleCard: selection.toggleCard,
    clearSelection: selection.clearSelection,
  });

  const selectedCards = useMemo(() => {
    if (selection.selectedIds.length === 0) {
      return [];
    }
    const byId = new Map(visibleCards.map((card) => [card.id, card]));
    return selection.selectedIds.flatMap((id) => {
      const card = byId.get(id);
      return card ? [card] : [];
    });
  }, [selection.selectedIds, visibleCards]);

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
          assignedUserIds: quickAddDefaults.assignedUserIds,
          awareUserIds:
            quickAddDefaults.awareUserIds.length > 0 ? quickAddDefaults.awareUserIds : awareUserIds,
          ...(quickAddDefaults.tags.length > 0 ? { tags: quickAddDefaults.tags } : {}),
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

  const selectionCacheRef = useRef<Map<string, CardRowSelection>>(new Map());
  const revealCheckbox = selection.selectMode || selection.selectedCount > 0;
  const selectionFor = useCallback(
    (cardId: string): CardRowSelection => {
      const selected = selection.isSelected(cardId);
      const cached = selectionCacheRef.current.get(cardId);
      if (
        cached &&
        cached.selected === selected &&
        cached.revealCheckbox === revealCheckbox &&
        cached.selectMode === selection.selectMode
      ) {
        return cached;
      }
      const next: CardRowSelection = {
        selected,
        revealCheckbox,
        selectMode: selection.selectMode,
        onToggle: (shiftKey: boolean) => selection.toggleCard(cardId, shiftKey),
      };
      selectionCacheRef.current.set(cardId, next);
      return next;
    },
    [revealCheckbox, selection],
  );

  const commitFilters = (next: BoardFilters, baseSearch: string) => {
    const params = serializeBoardFiltersToSearchParams(
      new URLSearchParams(baseSearch),
      next,
      users,
    );
    const search = params.toString();
    const nextSearch = search.length > 0 ? `?${search}` : '';
    const current = locationRef.current;
    const currentBackground = readBackgroundLocation(current.state);
    if (currentBackground) {
      navigate(
        { pathname: current.pathname, search: nextSearch },
        {
          replace: true,
          state: { backgroundLocation: { ...currentBackground, search: nextSearch } },
        },
      );
      return;
    }
    navigate({ pathname: current.pathname, search: nextSearch }, { replace: true });
  };

  const clearFilters = () => {
    if (!boardFiltersAreActive(filters)) {
      return;
    }
    const baseSearch = filterLocation.search;
    const previous = filters;
    commitFilters(emptyBoardFilters(), baseSearch);
    setFilterOpen(false);
    showToast({
      message: 'Filters cleared',
      undo: () => commitFilters(previous, baseSearch),
    });
  };

  useRegisterBoardFilters({
    open: filterOpen,
    toggle: () => setFilterOpen((open) => !open),
    close: () => setFilterOpen(false),
    clear: clearFilters,
  });

  const setPerson = (person: string) => {
    commitFilters({ person, tags: filters.tags }, filterLocation.search);
  };

  const toggleTag = (tag: string) => {
    const tags = filters.tags.includes(tag)
      ? filters.tags.filter((current) => current !== tag)
      : [...filters.tags, tag];
    commitFilters({ person: filters.person, tags }, filterLocation.search);
  };

  const filterCount = (filters.person === 'all' ? 0 : 1) + filters.tags.length;
  const matchedCount =
    filtered.todo.length +
    filtered.doing.length +
    filtered.blocked.length +
    filtered.done.length +
    filtered.snoozed.length;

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
          tags: quickAddDefaults.tags,
          assignedUserIds: quickAddDefaults.assignedUserIds,
        });
      }}
    />
  );

  const errorMessage = (error: unknown) =>
    isApiError(error) || error instanceof Error ? error.message : 'Unable to move the cards.';

  const persistBoardPatches = async (updates: BoardCardPatch[]) => {
    const snapshots = queryClient.getQueriesData<
      Card[] | InfiniteData<CardListPage | CardSearchPage>
    >({
      queryKey: ['cards', 'board'],
    });
    queryClient.setQueriesData<Card[] | InfiniteData<CardListPage | CardSearchPage>>(
      { queryKey: ['cards', 'board'] },
      (current) => {
        if (Array.isArray(current)) {
          return applyBoardCardPatches(current, updates);
        }
        if (current && typeof current === 'object' && Array.isArray(current.pages)) {
          return {
            ...current,
            pages: current.pages.map((page) => ({
              ...page,
              cards: applyBoardCardPatches(page.cards, updates),
            })),
          };
        }
        return current;
      },
    );
    try {
      await bulkUpdateCards(
        getAccessToken,
        {
          updates: updates.map((update) => ({
            cardId: update.cardId,
            ...(update.sortOrder !== undefined ? { sortOrder: update.sortOrder } : {}),
            ...(update.status !== undefined ? { status: update.status } : {}),
            ...(update.deferUntil !== undefined ? { deferUntil: update.deferUntil } : {}),
            ...(update.nextActionAt !== undefined ? { nextActionAt: update.nextActionAt } : {}),
            ...(update.nextActionReason !== undefined
              ? { nextActionReason: update.nextActionReason }
              : {}),
            ...(update.pinned !== undefined ? { pinned: update.pinned } : {}),
          })),
        },
        createIdempotencyKey('kanban-order'),
      );
      await invalidateCardsAndTags(queryClient);
    } catch (error) {
      for (const [key, data] of snapshots) {
        queryClient.setQueryData(key, data);
      }
      showToast({ message: errorMessage(error) });
    }
  };

  const serverGroupCards = (group: KanbanGroupId, groups: KanbanGroups): Card[] => {
    const byId = new Map(visibleCards.map((card) => [card.id, card]));
    return groups[group].flatMap((id) => {
      const card = byId.get(id);
      return card ? [card] : [];
    });
  };

  const applyPositionalDrop = (result: KanbanDropResult) => {
    if (result.cards.length === 0) {
      return;
    }
    if (moveBusyRef.current) {
      pendingDropRef.current = result;
      return;
    }
    if (result.target === 'snoozed') {
      if (result.origin !== 'snoozed') {
        window.setTimeout(() => {
          openQuickEdit('snooze', result.cards);
        }, 50);
      }
      return;
    }
    if (result.target === 'done') {
      if (result.origin !== 'done') {
        void applyDrop(result.cards, 'done', result.origin);
      }
      return;
    }
    if (result.target !== 'todo' && result.target !== 'doing' && result.target !== 'blocked') {
      return;
    }
    const updates = buildPositionalDropUpdates({
      destination: serverGroupCards(result.targetGroup, boardGroups),
      moving: result.cards,
      targetIndex: result.targetIndex,
      target: result.target,
      now: new Date(),
    });
    if (updates.length === 0) {
      return;
    }
    moveBusyRef.current = true;
    void persistBoardPatches(updates).finally(() => {
      finishMove();
    });
  };
  applyPositionalDropRef.current = applyPositionalDrop;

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
      await invalidateCardsAndTags(queryClient);
    } catch (error) {
      showToast({
        message:
          isApiError(error) || error instanceof Error ? error.message : 'Unable to move the cards.',
      });
    } finally {
      finishMove();
    }
  };

  const moveCards = (direction: 'left' | 'right') => {
    const focusedCardId = focusedIdRef.current;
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

  const reorderCard = (direction: 'up' | 'down') => {
    const focusedCardId = focusedIdRef.current;
    if (!focusedCardId || moveBusyRef.current) {
      return;
    }
    const card = visibleCards.find((candidate) => candidate.id === focusedCardId);
    if (!card) {
      return;
    }
    const group: KanbanGroupId = isCardDeferred(card, new Date())
      ? 'snoozed'
      : card.status === 'todo'
        ? card.pinned
          ? 'todo-pinned'
          : 'todo-unpinned'
        : card.status;
    if (
      group === 'done' ||
      group === 'snoozed' ||
      group === 'todo-pinned' ||
      group === 'todo-unpinned'
    ) {
      return;
    }
    const orderedIds = boardGroups[group];
    const target = keyboardReorderTarget({ orderedIds, cardId: card.id, direction });
    if (!target) {
      return;
    }
    const column = columnForGroup(group);
    if (column !== 'todo' && column !== 'doing' && column !== 'blocked') {
      return;
    }
    const updates = buildPositionalDropUpdates({
      destination: serverGroupCards(group, boardGroups),
      moving: [card],
      targetIndex: target.targetIndex,
      target: column,
      now: new Date(),
    });
    if (updates.length === 0) {
      return;
    }
    const nextIndex =
      direction === 'up' ? orderedIds.indexOf(card.id) - 1 : orderedIds.indexOf(card.id) + 1;
    setReorderAnnouncement(
      `Moved ${card.title} to position ${nextIndex + 1} of ${orderedIds.length}.`,
    );
    reorderScrollIdRef.current = card.id;
    moveBusyRef.current = true;
    void persistBoardPatches(updates).finally(() => {
      finishMove();
    });
  };

  useKanbanKeyboardNav({ columns: kanbanColumns, moveCards, reorderCard });

  const searchField = <CardSearchField searchText={searchText} onSearchChange={setSearchText} />;

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3">
      {searchSlot ? createPortal(searchField, searchSlot) : searchField}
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
            <button
              type="button"
              aria-expanded={filterOpen}
              aria-haspopup="dialog"
              onClick={() => setFilterOpen((open) => !open)}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3 text-sm font-medium text-slate-800"
            >
              <ListFilter className="h-4 w-4" aria-hidden="true" />
              Filter
              {filterCount > 0 ? (
                <span className="rounded-full bg-slate-900 px-1.5 text-xs text-white tabular-nums">
                  {filterCount}
                </span>
              ) : null}
            </button>
            <SelectModeButton pressed={selection.selectMode} onClick={selection.toggleSelectMode} />
          </div>
        </div>
        {filtersActive ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {personLabel ? (
              <button
                type="button"
                onClick={() => setPerson('all')}
                className="inline-flex h-7 items-center rounded-full bg-slate-900 px-2 text-xs font-medium text-white"
              >
                {`${personLabel} ×`}
              </button>
            ) : null}
            {filters.tags.map((tag) => (
              <button
                key={tag}
                type="button"
                onClick={() => toggleTag(tag)}
                className="inline-flex h-7 items-center rounded-full bg-sky-700 px-2 text-xs font-medium text-white"
              >
                {`#${tag} ×`}
              </button>
            ))}
            <button
              type="button"
              onClick={clearFilters}
              className="inline-flex h-7 items-center rounded-full px-2 text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              Clear
              <span className="ml-1 font-normal text-slate-500">x</span>
            </button>
          </div>
        ) : null}
      </div>

      {boardHasError ? (
        <p role="alert" className="rounded-xl bg-rose-50 px-3 py-2 text-sm text-rose-800">
          Unable to load the board.
          <button type="button" className="ml-2 underline" onClick={() => void refetchBoard()}>
            Retry
          </button>
        </p>
      ) : null}

      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {reorderAnnouncement}
      </div>
      {filtersActive && matchedCount === 0 ? (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700">
          <p>No cards match your filters</p>
          <button
            type="button"
            onClick={clearFilters}
            className="rounded-lg px-2 py-1 text-xs font-semibold text-slate-800 hover:bg-slate-100"
          >
            Clear
            <span className="ml-1 font-normal text-slate-500">x</span>
          </button>
        </div>
      ) : null}

      <KanbanBoardDnd
        cards={visibleCards}
        groups={boardGroups}
        selectedIds={selection.selectedIds}
        usersById={usersById}
        onDrop={applyPositionalDrop}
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
                expanded={todoExpanded}
                lockExpanded={filtersActive}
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
                const wakeIso =
                  card.nextActionReason === 'deferred' ? card.nextActionAt : card.deferUntil;
                if (!wakeIso) {
                  return null;
                }
                const chips = formatSnoozeChips(wakeIso, timeZone, now);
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
        <Suspense fallback={null}>
          <QuickAddModal
            open
            onClose={() => setMoreOptions(null)}
            currentUser={user}
            users={users}
            initialTitle={moreOptions.title}
            initialStatus={moreOptions.status}
            initialTags={moreOptions.tags}
            initialAssignedUserIds={moreOptions.assignedUserIds}
          />
        </Suspense>
      ) : null}
      <BoardFilterPopover
        open={filterOpen}
        onClose={() => setFilterOpen(false)}
        filters={filters}
        users={users}
        currentUserId={user.id}
        availableTags={availableTags}
        counts={filterCounts}
        onPersonChange={setPerson}
        onToggleTag={toggleTag}
        onClear={clearFilters}
      />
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

/** To-Do order is priority, so a drag inside the column does not shift siblings. */
const todoListStrategy: SortingStrategy = () => null;
const EMPTY_SORTABLE_IDS: string[] = [];

function TodoColumnBody({
  above,
  remaining,
  expanded,
  lockExpanded = false,
  onToggleExpanded,
  usersById,
  selectionFor,
  linkState,
}: {
  above: readonly Card[];
  remaining: readonly Card[];
  expanded: boolean;
  lockExpanded?: boolean;
  onToggleExpanded: () => void;
  usersById: ReadonlyMap<string, User>;
  selectionFor: (cardId: string) => CardRowSelection;
  linkState: unknown;
}) {
  const { projection, cardsById, draggingIds, draggingColumn } = useKanbanBoardDnd();
  const {
    pinned,
    visibleUnpinned,
    topUnpinned,
    restUnpinned,
    pinnedSortableIds,
    unpinnedSortableIds,
    moving,
  } = useMemo(() => {
    const serverCards = [...above, ...remaining];
    const serverPinned = serverCards.filter((card) => card.pinned);
    const serverUnpinned = serverCards.filter((card) => !card.pinned);
    const movingSet = new Set(draggingIds);
    const keepDraggedCards = (server: readonly Card[], projected: Card[]): Card[] => {
      if (draggingColumn !== 'todo') {
        return projected;
      }
      const stayed = server.filter(
        (card) => movingSet.has(card.id) && !projected.some((item) => item.id === card.id),
      );
      return stayed.length > 0 ? [...stayed, ...projected] : projected;
    };
    const nextPinned = keepDraggedCards(
      serverPinned,
      projection ? idsToCards(projection.groups['todo-pinned'], cardsById) : serverPinned,
    );
    const nextVisibleUnpinned = keepDraggedCards(
      serverUnpinned,
      projection
        ? idsToCards(projection.groups['todo-unpinned'], cardsById)
        : expanded
          ? serverUnpinned
          : serverUnpinned.slice(0, TOP_TODO_LIMIT),
    );
    const sortableId = (card: Card) => !movingSet.has(card.id) || draggingColumn === 'todo';
    return {
      pinned: nextPinned,
      visibleUnpinned: nextVisibleUnpinned,
      topUnpinned: nextVisibleUnpinned.slice(0, TOP_TODO_LIMIT),
      restUnpinned: expanded || projection ? nextVisibleUnpinned.slice(TOP_TODO_LIMIT) : [],
      pinnedSortableIds: nextPinned.filter(sortableId).map((card) => card.id),
      unpinnedSortableIds: nextVisibleUnpinned.filter(sortableId).map((card) => card.id),
      moving: movingSet,
    };
  }, [above, cardsById, draggingColumn, draggingIds, expanded, projection, remaining]);
  const row = (card: Card) =>
    moving.has(card.id) && draggingColumn !== 'todo' ? (
      <li
        key={card.id}
        aria-hidden="true"
        className="min-h-16 rounded-xl border border-dashed border-slate-300"
      />
    ) : (
      <SortableCardRow
        key={card.id}
        card={card}
        usersById={usersById}
        selection={selectionFor(card.id)}
        linkState={linkState}
      />
    );

  if (pinned.length === 0 && visibleUnpinned.length === 0) {
    return (
      <SortableContext items={EMPTY_SORTABLE_IDS} strategy={todoListStrategy}>
        <KanbanGroupFrame groupId="todo-unpinned">
          <p className="px-1 py-4 text-center text-xs text-slate-500">No cards</p>
        </KanbanGroupFrame>
      </SortableContext>
    );
  }

  return (
    <div className="space-y-2">
      {pinned.length > 0 ? (
        <SortableContext items={pinnedSortableIds} strategy={todoListStrategy}>
          <KanbanGroupFrame groupId="todo-pinned">
            <ul className="space-y-2">{pinned.map(row)}</ul>
          </KanbanGroupFrame>
        </SortableContext>
      ) : null}
      <SortableContext items={unpinnedSortableIds} strategy={todoListStrategy}>
        <KanbanGroupFrame groupId="todo-unpinned" className="space-y-2">
          {topUnpinned.length > 0 ? <ul className="space-y-2">{topUnpinned.map(row)}</ul> : null}
          <div className="flex items-center gap-2 py-1 text-[11px] font-semibold tracking-wide text-slate-500 uppercase">
            <span className="h-px flex-1 bg-slate-300" />
            Top 5
            <span className="h-px flex-1 bg-slate-300" />
          </div>
          {remaining.length > 0 && !lockExpanded ? (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={onToggleExpanded}
              className="min-h-11 w-full rounded-xl text-sm font-medium text-slate-700 hover:bg-white"
            >
              {expanded ? `Hide ${remaining.length} more` : `Show ${remaining.length} more`}
            </button>
          ) : null}
          {restUnpinned.length > 0 ? <ul className="space-y-2">{restUnpinned.map(row)}</ul> : null}
        </KanbanGroupFrame>
      </SortableContext>
    </div>
  );
}
