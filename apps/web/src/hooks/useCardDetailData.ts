import { useCallback, useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Card, CardStatus, User } from '@agent-kanban/shared';
import {
  changeCardStatus,
  fetchAgentConnections,
  fetchCard,
  fetchCardComments,
  fetchHouseholdUsers,
} from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import { findCachedCard } from '../lib/cachedCard.js';
import { invalidateCardsAndTags } from './useFilteredCards.js';

export interface UseCardDetailDataOptions {
  cardId: string;
  user: User;
  onStatusSuccess?: (updatedCard: Card) => void;
  onStatusError?: (err: unknown) => void;
}

export function useCardDetailData({
  cardId,
  user,
  onStatusSuccess,
  onStatusError,
}: UseCardDetailDataOptions) {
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
  const usersById = useMemo(() => new Map(users.map((member) => [member.id, member])), [users]);
  const card = cardQuery.data ?? null;

  const invalidateCardData = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['card', cardId] }),
      queryClient.invalidateQueries({ queryKey: ['card-comments', cardId] }),
      queryClient.invalidateQueries({ queryKey: ['card-attachments', cardId] }),
      queryClient.invalidateQueries({ queryKey: ['card-activity', cardId] }),
      invalidateCardsAndTags(queryClient),
    ]);
  }, [cardId, queryClient]);

  const statusMutation = useMutation({
    mutationFn: (nextStatus: CardStatus) => {
      const current = queryClient.getQueryData<Card>(['card', cardId]) ?? card;
      return changeCardStatus(getAccessToken, cardId, nextStatus, {
        ifUpdatedAt: current?.updatedAt,
      });
    },
    onMutate: async (nextStatus) => {
      await queryClient.cancelQueries({ queryKey: ['card', cardId] });
      const previousCard = queryClient.getQueryData<Card>(['card', cardId]);
      if (previousCard) {
        queryClient.setQueryData<Card>(['card', cardId], { ...previousCard, status: nextStatus });
      }
      return { previousCard };
    },
    onSuccess: (updatedCard) => {
      queryClient.setQueryData(['card', cardId], updatedCard);
      onStatusSuccess?.(updatedCard);
    },
    onError: (err, _vars, context) => {
      if (context?.previousCard) {
        queryClient.setQueryData(['card', cardId], context.previousCard);
      }
      onStatusError?.(err);
    },
    onSettled: () => {
      void invalidateCardData();
    },
  });

  return {
    cardQuery,
    usersQuery,
    connectionsQuery,
    commentsQuery,
    card,
    users,
    mentionUsers,
    mentionConnections,
    knownHandles,
    usersById,
    invalidateCardData,
    statusMutation,
  };
}
