import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Card } from '@agent-kanban/shared';
import type { ChecklistItemMarkState } from '../components/ChecklistItemMarks.js';
import { addChecklistItem, deleteChecklistItem, updateChecklistItem } from '../lib/api.js';
import { useAppAuth } from '../lib/auth.js';
import { patchChecklistItem } from '../lib/checklistItemPatch.js';

export interface ToggleChecklistItemInput {
  checklistId: string;
  itemId: string;
  checked: boolean;
  declined: boolean;
}

export interface UseChecklistMutationsOptions {
  cardId: string;
  invalidateCardData: () => Promise<void>;
  onError: (err: unknown) => void;
  onClearError: () => void;
}

export function useChecklistMutations({
  cardId,
  invalidateCardData,
  onError,
  onClearError,
}: UseChecklistMutationsOptions) {
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const [itemDrafts, setItemDrafts] = useState<Record<string, string>>({});
  const [pendingItemMarks, setPendingItemMarks] = useState<Record<string, ChecklistItemMarkState>>(
    {},
  );

  const toggleItemMutation = useMutation({
    mutationFn: ({ checklistId, itemId, checked, declined }: ToggleChecklistItemInput) =>
      updateChecklistItem(getAccessToken, cardId, checklistId, itemId, { checked, declined }),
    onMutate: async ({ checklistId, itemId, checked, declined }) => {
      await queryClient.cancelQueries({ queryKey: ['card', cardId] });
      const previousCard = queryClient.getQueryData<Card>(['card', cardId]);
      if (previousCard) {
        queryClient.setQueryData<Card>(
          ['card', cardId],
          patchChecklistItem(previousCard, checklistId, itemId, { checked, declined }),
        );
      }
      return { previousCard };
    },
    onError: (err, variables, context) => {
      if (context?.previousCard) {
        queryClient.setQueryData(['card', cardId], context.previousCard);
      }
      setPendingItemMarks((prev) => {
        const next = { ...prev };
        delete next[variables.itemId];
        return next;
      });
      onError(err);
    },
    onSuccess: (result, variables) => {
      queryClient.setQueryData(['card', cardId], result.card);
      setPendingItemMarks((prev) => {
        const next = { ...prev };
        delete next[variables.itemId];
        return next;
      });
      onClearError();
    },
    onSettled: () => {
      void invalidateCardData();
    },
  });

  const updateItemDueMutation = useMutation({
    mutationFn: ({
      checklistId,
      itemId,
      due,
    }: {
      checklistId: string;
      itemId: string;
      due: string | null;
    }) => updateChecklistItem(getAccessToken, cardId, checklistId, itemId, { due }),
    onMutate: async ({ checklistId, itemId, due }) => {
      await queryClient.cancelQueries({ queryKey: ['card', cardId] });
      const previousCard = queryClient.getQueryData<Card>(['card', cardId]);
      if (previousCard) {
        queryClient.setQueryData<Card>(
          ['card', cardId],
          patchChecklistItem(previousCard, checklistId, itemId, { due }),
        );
      }
      return { previousCard };
    },
    onError: (err, _variables, context) => {
      if (context?.previousCard) {
        queryClient.setQueryData(['card', cardId], context.previousCard);
      }
      onError(err);
    },
    onSuccess: (result) => {
      queryClient.setQueryData(['card', cardId], result.card);
      onClearError();
    },
    onSettled: () => {
      void invalidateCardData();
    },
  });

  const addChecklistItemMutation = useMutation({
    mutationFn: ({ checklistId, text }: { checklistId: string; text: string }) =>
      addChecklistItem(getAccessToken, cardId, checklistId, { text }),
    onSuccess: (result, variables) => {
      queryClient.setQueryData(['card', cardId], result.card);
      setItemDrafts((prev) => ({ ...prev, [variables.checklistId]: '' }));
      onClearError();
      void invalidateCardData();
    },
    onError,
  });

  const deleteItemMutation = useMutation({
    mutationFn: ({ checklistId, itemId }: { checklistId: string; itemId: string }) =>
      deleteChecklistItem(getAccessToken, cardId, checklistId, itemId),
    onSuccess: async (result) => {
      queryClient.setQueryData(['card', cardId], result.card);
      onClearError();
      await invalidateCardData();
    },
    onError,
  });

  const toggleItem = (input: ToggleChecklistItemInput) => {
    setPendingItemMarks((prev) => ({
      ...prev,
      [input.itemId]: { checked: input.checked, declined: input.declined },
    }));
    toggleItemMutation.mutate(input);
  };

  return {
    itemDrafts,
    setItemDrafts,
    pendingItemMarks,
    setPendingItemMarks,
    toggleItem,
    toggleItemMutation,
    updateItemDueMutation,
    addChecklistItemMutation,
    deleteItemMutation,
  };
}
