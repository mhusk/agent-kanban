import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { searchCardsPage } from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import { flattenSearchPages, nextSearchPageParam } from '../lib/cardSearch.js';
import { commandMatches } from '../lib/quickEdit.js';
import type { QuickEditKind } from '../lib/shortcuts.js';

export type PaletteInstantAction = 'complete' | 'archive' | 'pin' | 'rescore';

export type BoardPaletteAction =
  | 'toggle-view'
  | 'column-left'
  | 'column-right'
  | 'move-left'
  | 'move-right'
  | 'toggle-filters'
  | 'clear-filters';

interface PaletteCommand {
  id: string;
  label: string;
  section: 'Navigate' | 'Actions';
  keys?: string;
  run: () => void;
}

const NAV_COMMANDS: readonly { id: string; label: string; path: string }[] = [
  { id: 'goto-todo', label: 'Go to To-Do', path: '/' },
  { id: 'goto-active', label: 'Go to Active', path: '/active' },
  { id: 'goto-schedule', label: 'Go to Schedule', path: '/schedule' },
  { id: 'goto-analytics', label: 'Go to Analytics', path: '/analytics' },
  { id: 'goto-done', label: 'Go to Done', path: '/done' },
  { id: 'goto-settings', label: 'Go to Settings', path: '/settings' },
];

export function CommandPalette({
  open,
  onClose,
  onNavigate,
  onQuickAdd,
  onQuickEdit,
  onInstant,
  onBoard,
}: {
  open: boolean;
  onClose: () => void;
  onNavigate: (path: string) => void;
  onQuickAdd: () => void;
  onQuickEdit: (kind: QuickEditKind) => void;
  onInstant: (action: PaletteInstantAction) => void;
  onBoard: (action: BoardPaletteAction) => void;
}) {
  const { getAccessToken } = useAppAuth();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const listId = useId();
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed.length === 0) {
      setDebounced('');
      return;
    }
    const timer = window.setTimeout(() => setDebounced(trimmed), 200);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setDebounced('');
      setActiveIndex(0);
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    if (!open) {
      if (dialog.open) {
        dialog.close();
      }
      return;
    }
    const timer = window.setTimeout(() => {
      if (!dialog.open) {
        dialog.showModal();
      }
      dialog.querySelector<HTMLElement>('input')?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  const searchQuery = useInfiniteQuery({
    queryKey: ['palette-search', debounced],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      searchCardsPage(getAccessToken, debounced, {
        archived: 'false',
        cursor: pageParam,
        signal,
      }),
    getNextPageParam: nextSearchPageParam,
    enabled: open && debounced.length > 0,
  });

  const commands = useMemo<PaletteCommand[]>(() => {
    const navigate = NAV_COMMANDS.map((command) => ({
      id: command.id,
      label: command.label,
      section: 'Navigate' as const,
      run: () => onNavigate(command.path),
    }));
    const board: PaletteCommand[] = [
      {
        id: 'board-list',
        label: 'Board or Mobile',
        section: 'Navigate',
        keys: 'b',
        run: () => onBoard('toggle-view'),
      },
      {
        id: 'filter-board',
        label: 'Filter board',
        section: 'Navigate',
        keys: 'f',
        run: () => onBoard('toggle-filters'),
      },
      {
        id: 'clear-filters',
        label: 'Clear filters',
        section: 'Actions',
        keys: 'x',
        run: () => onBoard('clear-filters'),
      },
      {
        id: 'column-left',
        label: 'Previous column',
        section: 'Navigate',
        keys: '←',
        run: () => onBoard('column-left'),
      },
      {
        id: 'column-right',
        label: 'Next column',
        section: 'Navigate',
        keys: '→',
        run: () => onBoard('column-right'),
      },
      {
        id: 'move-left',
        label: 'Move card left',
        section: 'Actions',
        keys: '[',
        run: () => onBoard('move-left'),
      },
      {
        id: 'move-right',
        label: 'Move card right',
        section: 'Actions',
        keys: ']',
        run: () => onBoard('move-right'),
      },
    ];
    const actions: PaletteCommand[] = [
      { id: 'quick-add', label: 'New card', section: 'Navigate', run: onQuickAdd },
      { id: 'status', label: 'Status', section: 'Actions', run: () => onQuickEdit('status') },
      { id: 'complete', label: 'Complete', section: 'Actions', run: () => onInstant('complete') },
      { id: 'archive', label: 'Archive', section: 'Actions', run: () => onInstant('archive') },
      { id: 'members', label: 'Members', section: 'Actions', run: () => onQuickEdit('members') },
      { id: 'tags', label: 'Tags', section: 'Actions', run: () => onQuickEdit('tags') },
      { id: 'due', label: 'Due', section: 'Actions', run: () => onQuickEdit('due') },
      { id: 'snooze', label: 'Snooze', section: 'Actions', run: () => onQuickEdit('snooze') },
      { id: 'pin', label: 'Pin', section: 'Actions', run: () => onInstant('pin') },
      { id: 'rescore', label: 'Rescore', section: 'Actions', run: () => onInstant('rescore') },
    ];
    return [...navigate, ...board, ...actions].filter((command) =>
      commandMatches(command.label, query),
    );
  }, [onBoard, onInstant, onNavigate, onQuickAdd, onQuickEdit, query]);

  const cards = useMemo(
    () => (debounced.length > 0 ? flattenSearchPages(searchQuery.data?.pages) : []),
    [debounced, searchQuery.data?.pages],
  );
  const fetchedPageCount = searchQuery.data?.pages.length ?? 0;

  const {
    fetchNextPage: fetchNextSearchPage,
    hasNextPage: hasNextSearchPage,
    isError: isSearchError,
    isFetchingNextPage: isFetchingNextSearchPage,
  } = searchQuery;

  useEffect(() => {
    if (
      open &&
      debounced.length > 0 &&
      cards.length === 0 &&
      fetchedPageCount === 1 &&
      hasNextSearchPage &&
      !isFetchingNextSearchPage &&
      !isSearchError
    ) {
      void fetchNextSearchPage();
    }
  }, [
    cards.length,
    debounced,
    fetchNextSearchPage,
    fetchedPageCount,
    hasNextSearchPage,
    isFetchingNextSearchPage,
    isSearchError,
    open,
  ]);

  const itemCount = commands.length + cards.length;
  const safeIndex = itemCount === 0 ? 0 : Math.min(activeIndex, itemCount - 1);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  const runIndex = (index: number) => {
    if (index < commands.length) {
      commands[index]?.run();
      onClose();
      return;
    }
    const card = cards[index - commands.length];
    if (card) {
      onNavigate(`/cards/${card.id}`);
      onClose();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="command-palette-title"
      onClose={onClose}
      className="m-auto w-[calc(100%-2rem)] max-w-lg rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-xl"
    >
      <div className="p-4">
        <h2 id="command-palette-title" className="visually-hidden">
          Command palette
        </h2>
        <input
          aria-label="Command palette"
          aria-controls={listId}
          aria-activedescendant={itemCount > 0 ? `${listId}-${safeIndex}` : undefined}
          role="combobox"
          aria-expanded="true"
          autoFocus
          value={query}
          placeholder="Search commands and cards"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              if (itemCount === 0) {
                return;
              }
              setActiveIndex((current) => Math.min(itemCount - 1, current + 1));
              return;
            }
            if (event.key === 'ArrowUp') {
              event.preventDefault();
              if (itemCount === 0) {
                return;
              }
              setActiveIndex((current) => Math.max(0, current - 1));
              return;
            }
            if (event.key === 'Enter') {
              event.preventDefault();
              runIndex(safeIndex);
            }
          }}
          className="min-h-11 w-full rounded-xl border border-slate-300 px-3 text-sm"
        />
        <ul
          id={listId}
          role="listbox"
          aria-label="Commands and cards"
          className="mt-3 max-h-80 overflow-y-auto"
        >
          {commands.map((command, index) => (
            <li
              key={command.id}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={index === safeIndex}
            >
              <button
                type="button"
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => runIndex(index)}
                className={[
                  'flex min-h-11 w-full items-center justify-between rounded-xl px-3 text-left text-sm',
                  index === safeIndex
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-800 hover:bg-slate-100',
                ].join(' ')}
              >
                <span>{command.label}</span>
                <span className={index === safeIndex ? 'text-slate-300' : 'text-slate-500'}>
                  {command.keys ?? command.section}
                </span>
              </button>
            </li>
          ))}
          {cards.map((card, cardIndex) => {
            const index = commands.length + cardIndex;
            return (
              <li
                key={card.id}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === safeIndex}
              >
                <button
                  type="button"
                  onMouseEnter={() => setActiveIndex(index)}
                  onClick={() => runIndex(index)}
                  className={[
                    'flex min-h-11 w-full items-center rounded-xl px-3 text-left text-sm',
                    index === safeIndex
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-800 hover:bg-slate-100',
                  ].join(' ')}
                >
                  {card.title}
                </button>
              </li>
            );
          })}
          {itemCount === 0 ? (
            <li className="px-3 py-4 text-sm text-slate-500">
              {debounced.length > 0 && searchQuery.isFetching ? 'Searching…' : 'No matches'}
            </li>
          ) : null}
        </ul>
        {debounced.length > 0 && searchQuery.hasNextPage ? (
          <div className="mt-2 border-t border-slate-200 pt-2">
            <button
              type="button"
              disabled={searchQuery.isFetchingNextPage}
              onClick={() => {
                void searchQuery.fetchNextPage();
              }}
              className="min-h-11 w-full rounded-xl border border-slate-300 bg-white px-3 text-sm font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-60"
            >
              {searchQuery.isFetchingNextPage ? 'Loading more matches…' : 'Load more matches'}
            </button>
          </div>
        ) : null}
      </div>
    </dialog>
  );
}
