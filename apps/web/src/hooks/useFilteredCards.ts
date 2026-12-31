import { useEffect, useMemo, useState } from 'react';
import { useInfiniteQuery, useQuery, type QueryClient } from '@tanstack/react-query';
import type { Card, CardStatus, User } from '@agent-kanban/shared';
import { fetchCardsPage, fetchHouseholdUsers, searchCardsPage } from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import { flattenSearchPages, nextSearchPageParam } from '../lib/cardSearch.js';
import { TAGS_QUERY_KEY, cardMatchesSelectedTag, collectAvailableTags } from '../lib/tagPicker.js';

export function invalidateCardsAndTags(queryClient: QueryClient): Promise<void> {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ['cards'] }),
    queryClient.invalidateQueries({ queryKey: ['schedule'] }),
    queryClient.invalidateQueries({ queryKey: ['analytics'] }),
    queryClient.invalidateQueries({ queryKey: TAGS_QUERY_KEY }),
  ]).then(() => undefined);
}

export type PersonFilterValue = 'all' | 'me' | string;

export interface UseFilteredCardsOptions {
  statuses: readonly CardStatus[];
  archived?: 'true' | 'false' | 'all';
  includeAllArchivedStatuses?: boolean;
  currentUserId: string;
  sort?: 'priority' | 'updated';
}

export interface UseFilteredCardsResult {
  searchText: string;
  setSearchText: (value: string) => void;
  selectedTag: string | null;
  setSelectedTag: (value: string | null) => void;
  personFilter: PersonFilterValue;
  setPersonFilter: (value: PersonFilterValue) => void;
  availableTags: string[];
  cards: Card[];
  allStatusCards: Card[];
  users: User[];
  usersById: Map<string, User>;
  isLoading: boolean;
  isFetching: boolean;
  error: unknown;
  refetch: () => Promise<unknown>;
  hasActiveFilters: boolean;
  clearFilters: () => void;
}

export function useFilteredCards({
  statuses,
  archived = 'false',
  includeAllArchivedStatuses = false,
  currentUserId,
  sort,
}: UseFilteredCardsOptions): UseFilteredCardsResult {
  const { getAccessToken } = useAppAuth();
  const [searchText, setSearchText] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [selectedTag, setSelectedTag] = useState<string | null>(null);
  const [personFilter, setPersonFilter] = useState<PersonFilterValue>('all');

  useEffect(() => {
    const trimmed = searchText.trim();
    if (trimmed.length === 0) {
      setDebouncedSearch('');
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedSearch(trimmed);
    }, 200);
    return () => {
      window.clearTimeout(timer);
    };
  }, [searchText]);

  const statusKey = statuses.join(',');
  const isSearching = debouncedSearch.length > 0;

  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: ({ signal }) => fetchHouseholdUsers(getAccessToken, signal),
    staleTime: 60_000,
  });

  const listQuery = useInfiniteQuery({
    queryKey: ['cards', { status: statusKey, archived, includeAllArchivedStatuses, sort }],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      fetchCardsPage(
        getAccessToken,
        {
          ...(includeAllArchivedStatuses ? {} : { status: statusKey }),
          archived,
          ...(sort !== undefined ? { sort } : {}),
          cursor: pageParam,
        },
        signal,
      ),
    getNextPageParam: nextSearchPageParam,
    enabled: !isSearching,
  });

  const {
    fetchNextPage: fetchNextListPage,
    hasNextPage: hasNextListPage,
    isError: isListError,
    isFetchingNextPage: isFetchingNextListPage,
  } = listQuery;

  useEffect(() => {
    if (!isSearching && hasNextListPage && !isFetchingNextListPage && !isListError) {
      void fetchNextListPage();
    }
  }, [fetchNextListPage, hasNextListPage, isFetchingNextListPage, isListError, isSearching]);

  const searchQuery = useInfiniteQuery({
    queryKey: [
      'cards',
      'search',
      { status: statusKey, archived, includeAllArchivedStatuses, sort, q: debouncedSearch },
    ],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      searchCardsPage(getAccessToken, debouncedSearch, {
        archived,
        cursor: pageParam,
        signal,
      }),
    getNextPageParam: nextSearchPageParam,
    enabled: isSearching,
  });

  const {
    fetchNextPage: fetchNextSearchPage,
    hasNextPage: hasNextSearchPage,
    isError: isSearchError,
    isFetchingNextPage: isFetchingNextSearchPage,
  } = searchQuery;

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

  const users = useMemo(() => usersQuery.data ?? [], [usersQuery.data]);
  const usersById = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);

  const searchedCards = useMemo(() => {
    if (!isSearching) {
      return [];
    }
    return flattenSearchPages(searchQuery.data?.pages).filter(
      (card) => statuses.includes(card.status) || (includeAllArchivedStatuses && card.archived),
    );
  }, [includeAllArchivedStatuses, isSearching, searchQuery.data?.pages, statuses]);

  const listCards = useMemo(() => {
    if (isSearching) {
      return [];
    }
    const flattened = flattenSearchPages(listQuery.data?.pages);
    if (!includeAllArchivedStatuses) {
      return flattened;
    }
    return flattened.filter((card) => statuses.includes(card.status) || card.archived);
  }, [includeAllArchivedStatuses, isSearching, listQuery.data?.pages, statuses]);

  const allStatusCards = useMemo(
    () => (isSearching ? searchedCards : listCards),
    [isSearching, listCards, searchedCards],
  );

  const availableTags = useMemo(() => collectAvailableTags(allStatusCards), [allStatusCards]);

  const filteredCards = useMemo(() => {
    return allStatusCards.filter((card) => {
      if (!cardMatchesSelectedTag(card.tags, selectedTag)) {
        return false;
      }
      if (personFilter === 'me') {
        if (!card.assignedUserIds.includes(currentUserId)) {
          return false;
        }
      } else if (personFilter !== 'all') {
        if (!card.assignedUserIds.includes(personFilter)) {
          return false;
        }
      }
      return true;
    });
  }, [allStatusCards, selectedTag, personFilter, currentUserId]);

  const hasActiveFilters =
    searchText.trim().length > 0 || selectedTag !== null || personFilter !== 'all';

  const clearFilters = () => {
    setSearchText('');
    setDebouncedSearch('');
    setSelectedTag(null);
    setPersonFilter('all');
  };

  return {
    searchText,
    setSearchText,
    selectedTag,
    setSelectedTag,
    personFilter,
    setPersonFilter,
    availableTags,
    cards: filteredCards,
    allStatusCards,
    users,
    usersById,
    isLoading: isSearching ? searchQuery.isPending : listQuery.isPending,
    isFetching: isSearching ? searchQuery.isFetching : listQuery.isFetching,
    error: isSearching ? searchQuery.error : listQuery.error,
    refetch: () => (isSearching ? searchQuery.refetch() : listQuery.refetch()),
    hasActiveFilters,
    clearFilters,
  };
}
