import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Card, CardStatus, User } from '@agent-kanban/shared';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { AttachmentSection } from '../components/AttachmentSection.js';
import { CardDetailsForm } from '../components/cardDetail/CardDetailsForm.js';
import { ChecklistsSection } from '../components/cardDetail/ChecklistsSection.js';
import { CommentsSection } from '../components/cardDetail/CommentsSection.js';
import { LinksSection } from '../components/cardDetail/LinksSection.js';
import { NextActionSection } from '../components/cardDetail/NextActionSection.js';
import { invalidateCardsAndTags } from '../hooks/useFilteredCards.js';
import { useRegisterDetailCard } from '../hooks/useListKeyboardNav.js';
import {
  archiveCard,
  changeCardStatus,
  completeCard,
  fetchAgentConnections,
  fetchCard,
  fetchCardActivity,
  fetchCardAttachments,
  fetchCardComments,
  fetchHouseholdUsers,
  isApiError,
  rescoreCard,
  updateCardNextAction,
  updateCardPinned,
} from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import { findCachedCard } from '../lib/cachedCard.js';
import { NEXT_ACTION_REASON_LABELS, formatScheduleInstant } from '../lib/scheduleUi.js';

export function CardDetailPage({ user }: { user: User }) {
  const { id: cardId = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();

  const cardQuery = useQuery<Card>({
    queryKey: ['card', cardId],
    queryFn: ({ signal }) => fetchCard(getAccessToken, cardId, signal),
    enabled: cardId.length > 0,
    placeholderData: () => findCachedCard(queryClient, cardId),
  });

  const usersQuery = useQuery({
    queryKey: ['users'],
    queryFn: ({ signal }) => fetchHouseholdUsers(getAccessToken, signal),
    staleTime: 60_000,
  });

  const connectionsQuery = useQuery({
    queryKey: ['agent-connections', user.id],
    queryFn: ({ signal }) => fetchAgentConnections(getAccessToken, signal),
    staleTime: 60_000,
  });

  const commentsQuery = useQuery({
    queryKey: ['card-comments', cardId],
    queryFn: ({ signal }) => fetchCardComments(getAccessToken, cardId, signal),
    enabled: cardId.length > 0,
  });

  const activityQuery = useQuery({
    queryKey: ['card-activity', cardId],
    queryFn: ({ signal }) => fetchCardActivity(getAccessToken, cardId, signal),
    enabled: cardId.length > 0,
  });

  useQuery({
    queryKey: ['card-attachments', cardId],
    queryFn: ({ signal }) => fetchCardAttachments(getAccessToken, cardId, signal),
    enabled: cardId.length > 0,
  });

  const users = useMemo(() => usersQuery.data ?? [], [usersQuery.data]);
  const mentionUsers = useMemo(() => (users.length > 0 ? users : [user]), [users, user]);
  const mentionConnections = useMemo(() => connectionsQuery.data ?? [], [connectionsQuery.data]);
  const knownHandles = useMemo(() => {
    const handles = mentionUsers.map((member) => member.handle.toLowerCase());
    for (const connection of mentionConnections) {
      if (!connection.revoked && connection.handle) {
        handles.push(connection.handle.toLowerCase());
      }
    }
    return new Set(handles);
  }, [mentionUsers, mentionConnections]);
  const usersById = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);
  const card = cardQuery.data;

  const [editMessage, setEditMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const [customNextAction, setCustomNextAction] = useState('');

  const invalidateCardData = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['card', cardId] }),
      queryClient.invalidateQueries({ queryKey: ['card-comments', cardId] }),
      queryClient.invalidateQueries({ queryKey: ['card-activity', cardId] }),
      invalidateCardsAndTags(queryClient),
    ]);
  };

  const handleMutationError = (err: unknown) => {
    if (isApiError(err)) {
      setActionError(err.message);
    } else if (err instanceof Error) {
      setActionError(err.message);
    } else {
      setActionError('Action failed. Please try again.');
    }
  };

  const statusMutation = useMutation({
    mutationFn: (nextStatus: CardStatus) =>
      changeCardStatus(getAccessToken, cardId, nextStatus, {
        ifUpdatedAt: card?.updatedAt,
      }),
    onMutate: async (nextStatus) => {
      await queryClient.cancelQueries({ queryKey: ['card', cardId] });
      const previousCard = queryClient.getQueryData<Card>(['card', cardId]);
      if (previousCard) {
        queryClient.setQueryData<Card>(['card', cardId], {
          ...previousCard,
          status: nextStatus,
        });
      }
      return { previousCard };
    },
    onSuccess: (updatedCard) => {
      queryClient.setQueryData(['card', cardId], updatedCard);
      setActionError(null);
    },
    onError: (err, _vars, context) => {
      if (context?.previousCard) {
        queryClient.setQueryData(['card', cardId], context.previousCard);
      }
      handleMutationError(err);
    },
    onSettled: () => {
      void invalidateCardData();
    },
  });

  const completeMutation = useMutation({
    mutationFn: () =>
      completeCard(getAccessToken, cardId, {
        ifUpdatedAt: card?.updatedAt,
      }),
    onSuccess: async (result) => {
      queryClient.setQueryData(['card', cardId], result.card);
      setActionError(null);
      setEditMessage(
        result.recurringReset
          ? 'Completed and reset for the next occurrence.'
          : 'Marked as complete.',
      );
      await invalidateCardData();
    },
    onError: handleMutationError,
  });

  const archiveMutation = useMutation({
    mutationFn: (archived: boolean) =>
      archiveCard(getAccessToken, cardId, archived, {
        ifUpdatedAt: card?.updatedAt,
      }),
    onSuccess: async () => {
      setActionError(null);
      await invalidateCardData();
    },
    onError: handleMutationError,
  });

  const pinMutation = useMutation({
    mutationFn: (pinned: boolean) => {
      if (!card) {
        throw new Error('Card not loaded');
      }
      return updateCardPinned(getAccessToken, card.id, pinned, card.updatedAt);
    },
    onSuccess: async (updatedCard, pinned) => {
      queryClient.setQueryData(['card', cardId], updatedCard);
      setActionError(null);
      setEditMessage(pinned ? 'Pinned to the top of To-Do.' : 'Unpinned.');
      await invalidateCardData();
    },
    onError: handleMutationError,
  });

  const rescoreMutation = useMutation({
    mutationFn: () => {
      if (!card) {
        throw new Error('Card not loaded');
      }
      return rescoreCard(getAccessToken, card.id, { ifUpdatedAt: card.updatedAt });
    },
    onSuccess: async (updatedCard) => {
      queryClient.setQueryData(['card', cardId], updatedCard);
      setActionError(null);
      setEditMessage('AI rescore requested. The priority score was cleared.');
      await invalidateCardData();
    },
    onError: handleMutationError,
  });

  const nextActionMutation = useMutation({
    mutationFn: ({
      nextActionAt,
      nextActionReason,
    }: {
      nextActionAt: string | null;
      nextActionReason: Card['nextActionReason'];
    }) => {
      if (!card) {
        throw new Error('Card not loaded');
      }
      return updateCardNextAction(
        getAccessToken,
        card.id,
        { nextActionAt, nextActionReason },
        card.updatedAt,
      );
    },
    onMutate: async () => ({ previousReason: card?.nextActionReason ?? null }),
    onSuccess: async (updatedCard, variables, context) => {
      queryClient.setQueryData(['card', cardId], updatedCard);
      setActionError(null);
      setCustomNextAction('');
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (variables.nextActionAt === null) {
        setEditMessage(
          context?.previousReason === 'deferred' || context?.previousReason === null
            ? 'Awake. This card is back on To-Do.'
            : 'Next action cleared.',
        );
      } else if (variables.nextActionReason === 'deferred') {
        setEditMessage(`Snoozed until ${formatScheduleInstant(variables.nextActionAt, tz)}.`);
      } else {
        const reasonLabel = variables.nextActionReason
          ? NEXT_ACTION_REASON_LABELS[variables.nextActionReason]
          : 'Next action';
        setEditMessage(
          `${reasonLabel} set for ${formatScheduleInstant(variables.nextActionAt, tz)}.`,
        );
      }
      await invalidateCardData();
    },
    onError: handleMutationError,
  });

  useRegisterDetailCard(card ?? null);

  if (cardQuery.isPending) {
    return (
      <section className="space-y-4" aria-busy="true" aria-label="Loading card details">
        <div className="h-8 w-28 animate-pulse rounded-xl bg-slate-200" />
        <div className="h-44 animate-pulse rounded-2xl border border-slate-200 bg-white" />
        <div className="h-64 animate-pulse rounded-2xl border border-slate-200 bg-white" />
      </section>
    );
  }

  if (cardQuery.error) {
    const isNotFound = isApiError(cardQuery.error) && cardQuery.error.status === 404;
    return (
      <section className="space-y-4">
        <Link
          to="/"
          className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3.5 text-sm font-medium text-slate-800 hover:bg-slate-100"
        >
          ← Back
        </Link>
        <div className="rounded-2xl border border-rose-200 bg-white p-6">
          <h1 id="main-content" tabIndex={-1} className="text-lg font-semibold text-slate-900">
            {isNotFound ? 'Card not found' : 'Unable to load card'}
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            {isNotFound
              ? 'This card does not exist or is not shared with your account.'
              : cardQuery.error instanceof Error
                ? cardQuery.error.message
                : 'An unexpected error occurred.'}
          </p>
        </div>
      </section>
    );
  }

  if (!card) {
    return null;
  }

  const comments = commentsQuery.data ?? [];
  const activity = activityQuery.data?.activity ?? [];
  const clearActionError = () => setActionError(null);

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => {
            if (window.history.length > 1) {
              navigate(-1);
            } else {
              navigate('/');
            }
          }}
          className="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-3.5 text-sm font-medium text-slate-800 hover:bg-slate-100"
        >
          ← Back
        </button>

        <div className="flex flex-wrap items-center gap-2">
          {card.priorityScore !== null ? (
            <span className="rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs font-semibold text-sky-900 tabular-nums">
              Priority {card.priorityScore}
            </span>
          ) : (
            <span className="rounded-lg border border-slate-200 bg-slate-100 px-2.5 py-1 text-xs font-medium text-slate-600">
              Unscored
            </span>
          )}
          {card.archived ? (
            <span className="rounded-lg bg-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-700">
              Archived
            </span>
          ) : null}
        </div>
      </div>

      {actionError ? (
        <p
          role="alert"
          className="rounded-2xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800"
        >
          {actionError}
        </p>
      ) : null}

      {editMessage ? (
        <p
          role="status"
          className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900"
        >
          {editMessage}
        </p>
      ) : null}

      {/* Status pills + Primary Complete & Archive actions */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
        <h1
          id="main-content"
          tabIndex={-1}
          className="text-xl font-semibold wrap-break-word text-slate-900"
        >
          {card.title}
        </h1>
        {card.priorityReason ? (
          <p className="mt-1 text-xs text-slate-600">{card.priorityReason}</p>
        ) : null}

        <div
          className="mt-4 flex flex-wrap items-center gap-2"
          role="group"
          aria-label="Card status"
        >
          {(['todo', 'doing', 'blocked'] as const).map((statusOption) => {
            const label =
              statusOption === 'todo' ? 'To-Do' : statusOption === 'doing' ? 'Doing' : 'Blocked';
            const active = card.status === statusOption;
            return (
              <button
                key={statusOption}
                type="button"
                aria-pressed={active}
                disabled={statusMutation.isPending}
                onClick={() => statusMutation.mutate(statusOption)}
                className={[
                  'min-h-11 rounded-xl px-4 py-2 text-xs font-semibold transition',
                  active
                    ? 'bg-slate-900 text-white'
                    : 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-100',
                ].join(' ')}
              >
                {label}
              </button>
            );
          })}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2.5 border-t border-slate-100 pt-3">
          {card.recurrence === null && card.status === 'done' ? (
            <button
              type="button"
              disabled={statusMutation.isPending}
              onClick={() => statusMutation.mutate('todo')}
              className="min-h-11 rounded-xl bg-sky-700 px-4 py-2 text-sm font-semibold text-white hover:bg-sky-800 disabled:opacity-60"
            >
              Reopen to To-Do
            </button>
          ) : (
            <button
              type="button"
              disabled={completeMutation.isPending}
              onClick={() => completeMutation.mutate()}
              className="min-h-11 rounded-xl bg-emerald-700 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-60"
            >
              {card.recurrence !== null ? 'Complete & Reset' : 'Complete'}
            </button>
          )}

          <button
            type="button"
            disabled={archiveMutation.isPending}
            onClick={() => archiveMutation.mutate(!card.archived)}
            className="min-h-11 rounded-xl border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-60"
          >
            {card.archived ? 'Unarchive' : 'Archive'}
          </button>

          <button
            type="button"
            aria-pressed={card.pinned}
            disabled={pinMutation.isPending}
            onClick={() => pinMutation.mutate(!card.pinned)}
            className={[
              'min-h-11 rounded-xl px-4 py-2 text-sm font-semibold disabled:opacity-60',
              card.pinned
                ? 'border border-amber-400 bg-amber-50 text-amber-950 hover:bg-amber-100'
                : 'border border-slate-300 bg-white text-slate-800 hover:bg-slate-100',
            ].join(' ')}
          >
            {card.pinned ? 'Unpin' : 'Pin'}
          </button>

          <button
            type="button"
            disabled={rescoreMutation.isPending}
            onClick={() => rescoreMutation.mutate()}
            className="min-h-11 rounded-xl border border-sky-300 bg-sky-50 px-4 py-2 text-sm font-semibold text-sky-900 hover:bg-sky-100 disabled:opacity-60"
          >
            {rescoreMutation.isPending ? 'Requesting…' : 'Request AI Rescore'}
          </button>
        </div>
      </div>

      <NextActionSection
        card={card}
        customNextAction={customNextAction}
        onCustomNextActionChange={setCustomNextAction}
        pending={nextActionMutation.isPending}
        onSetNextAction={(nextActionAt, nextActionReason) =>
          nextActionMutation.mutate({ nextActionAt, nextActionReason })
        }
      />

      <CardDetailsForm
        card={card}
        users={users}
        onEditMessage={setEditMessage}
        onError={handleMutationError}
        onClearError={clearActionError}
        invalidateCardData={invalidateCardData}
        onSetCheckBack={(nextActionAt) =>
          nextActionMutation.mutate({ nextActionAt, nextActionReason: 'waiting_on_person' })
        }
      />

      <ChecklistsSection
        card={card}
        onError={handleMutationError}
        onClearError={clearActionError}
        invalidateCardData={invalidateCardData}
      />

      <LinksSection
        card={card}
        onError={handleMutationError}
        onClearError={clearActionError}
        invalidateCardData={invalidateCardData}
      />

      {/* Photo & PDF Attachments */}
      <AttachmentSection cardId={card.id} />

      <CommentsSection
        user={user}
        cardId={card.id}
        comments={comments}
        activity={activity}
        commentsQuery={commentsQuery}
        activityQuery={activityQuery}
        mentionUsers={mentionUsers}
        mentionConnections={mentionConnections}
        knownHandles={knownHandles}
        usersById={usersById}
        onError={handleMutationError}
        onClearError={clearActionError}
        invalidateCardData={invalidateCardData}
      />
    </section>
  );
}
