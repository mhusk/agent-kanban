import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { Card, User } from '@agent-kanban/shared';
import { BulkActionBar, SelectModeButton } from '../components/BulkActionBar.js';
import { CardRow, cardRowSelection } from '../components/CardRow.js';
import { FilterBar } from '../components/FilterBar.js';
import { cardSelectionContextKey, useCardSelection } from '../hooks/useCardSelection.js';
import { useRegisterListCursor } from '../hooks/useListKeyboardNav.js';
import { invalidateCardsAndTags, useFilteredCards } from '../hooks/useFilteredCards.js';
import { updateCardNextAction } from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import { buildFollowUpPresets, formatNextActionLabel } from '../lib/scheduleUi.js';

const ACTIVE_STATUSES = ['doing', 'blocked'] as const;

function BlockedFollowUpControl({ card }: { card: Card }) {
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const presets = buildFollowUpPresets(new Date());
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const activeFollowUpAt =
    card.nextActionReason === 'follow_up' || card.nextActionReason === 'waiting_on_person'
      ? card.nextActionAt
      : card.nextActionReason === null
        ? card.followUpAt
        : null;
  const activeReason =
    card.nextActionReason === 'follow_up' || card.nextActionReason === 'waiting_on_person'
      ? card.nextActionReason
      : 'follow_up';

  const apply = async (nextActionAt: string | null) => {
    setPending(true);
    setError(null);
    try {
      await updateCardNextAction(
        getAccessToken,
        card.id,
        {
          nextActionAt,
          nextActionReason: nextActionAt === null ? null : 'follow_up',
        },
        card.updatedAt,
      );
      await invalidateCardsAndTags(queryClient);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update the follow-up.');
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      className="mt-3 space-y-2"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {activeFollowUpAt ? (
        <span className="inline-flex items-center rounded-md bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-800">
          {formatNextActionLabel(activeFollowUpAt, activeReason, timeZone, new Date())}
        </span>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {presets.map((preset) => (
          <button
            key={preset.id}
            type="button"
            disabled={pending}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void apply(preset.followUpAt);
            }}
            className="min-h-11 rounded-xl border border-slate-300 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 disabled:opacity-60"
          >
            {preset.label}
          </button>
        ))}
        {activeFollowUpAt ? (
          <button
            type="button"
            disabled={pending}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              void apply(null);
            }}
            className="min-h-11 rounded-xl bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800 disabled:opacity-60"
          >
            {pending ? 'Saving…' : 'Clear'}
          </button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-xs text-rose-700">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function ActivePage({ user }: { user: User }) {
  const {
    searchText,
    setSearchText,
    selectedTag,
    setSelectedTag,
    personFilter,
    setPersonFilter,
    availableTags,
    cards,
    users,
    usersById,
    isLoading,
    error,
    refetch,
    hasActiveFilters,
    clearFilters,
  } = useFilteredCards({
    statuses: ACTIVE_STATUSES,
    archived: 'false',
    currentUserId: user.id,
    sort: 'updated',
  });

  const doingCards = cards.filter((card) => card.status === 'doing');
  const blockedCards = cards.filter((card) => card.status === 'blocked');
  const orderedCards = [...doingCards, ...blockedCards];
  const orderedIds = orderedCards.map((card) => card.id);
  const selection = useCardSelection(
    orderedIds,
    cardSelectionContextKey(['active', searchText, selectedTag, personFilter]),
  );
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
      <div className="flex items-center justify-between gap-3">
        <h1 id="main-content" tabIndex={-1} className="text-2xl font-semibold tracking-tight">
          Active
        </h1>
        <div className="flex items-center gap-2">
          <SelectModeButton pressed={selection.selectMode} onClick={selection.toggleSelectMode} />
          {!isLoading ? (
            <span className="rounded-full bg-slate-200 px-2.5 py-0.5 text-xs font-semibold text-slate-700 tabular-nums">
              {cards.length}
            </span>
          ) : null}
        </div>
      </div>

      <FilterBar
        searchText={searchText}
        onSearchChange={setSearchText}
        selectedTag={selectedTag}
        onTagChange={setSelectedTag}
        availableTags={availableTags}
        personFilter={personFilter}
        onPersonFilterChange={setPersonFilter}
        users={users}
        currentUserId={user.id}
      />

      {isLoading ? (
        <div className="space-y-2.5" aria-busy="true" aria-label="Loading active cards">
          <div className="h-20 animate-pulse rounded-2xl border border-slate-200 bg-white" />
          <div className="h-20 animate-pulse rounded-2xl border border-slate-200 bg-white" />
        </div>
      ) : error ? (
        <div role="alert" className="rounded-2xl border border-rose-200 bg-white p-4 text-sm">
          <p className="font-medium text-rose-800">
            {error instanceof Error ? error.message : 'Unable to load active cards.'}
          </p>
          <button
            type="button"
            onClick={() => {
              void refetch();
            }}
            className="mt-3 min-h-11 rounded-xl bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
          >
            Retry
          </button>
        </div>
      ) : (
        <div className="space-y-6">
          <section aria-labelledby="doing-heading" className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h2
                id="doing-heading"
                className="text-sm font-semibold tracking-wide text-slate-600 uppercase"
              >
                Doing ({doingCards.length})
              </h2>
            </div>
            {doingCards.length === 0 ? (
              <p className="rounded-2xl border border-dashed border-slate-300 bg-white p-4 text-sm text-slate-500">
                {hasActiveFilters ? 'No Doing cards match your filters.' : 'Nothing in progress.'}
              </p>
            ) : (
              <ul className="space-y-2.5">
                {doingCards.map((card) => (
                  <CardRow
                    key={card.id}
                    card={card}
                    usersById={usersById}
                    selection={cardRowSelection(selection, card.id)}
                  />
                ))}
              </ul>
            )}
          </section>

          <section aria-labelledby="blocked-heading" className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h2
                id="blocked-heading"
                className="text-sm font-semibold tracking-wide text-slate-600 uppercase"
              >
                Blocked ({blockedCards.length})
              </h2>
            </div>
            {blockedCards.length === 0 ? (
              <p className="rounded-2xl border border-dashed border-slate-300 bg-white p-4 text-sm text-slate-500">
                {hasActiveFilters ? 'No Blocked cards match your filters.' : 'No blocked cards.'}
              </p>
            ) : (
              <ul className="space-y-2.5">
                {blockedCards.map((card) => (
                  <CardRow
                    key={card.id}
                    card={card}
                    usersById={usersById}
                    selection={cardRowSelection(selection, card.id)}
                    extra={<BlockedFollowUpControl card={card} />}
                  />
                ))}
              </ul>
            )}
          </section>

          {hasActiveFilters && cards.length === 0 ? (
            <button
              type="button"
              onClick={clearFilters}
              className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-100"
            >
              Clear filters
            </button>
          ) : null}
        </div>
      )}
      <BulkActionBar
        selectedCards={selectedCards}
        orderedCount={orderedIds.length}
        onSelectAll={selection.selectAllVisible}
        onClear={selection.clearSelection}
      />
    </section>
  );
}
