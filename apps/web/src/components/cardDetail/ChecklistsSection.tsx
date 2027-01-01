import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Card } from '@agent-kanban/shared';
import { useChecklistMutations } from '../../hooks/useChecklistMutations.js';
import { createChecklist, deleteChecklist, reorderChecklistItems } from '../../lib/api.js';
import { useAppAuth } from '../../lib/auth.js';
import { reorderChecklistItemsInCard } from '../../lib/checklistItemPatch.js';
import { formatChecklistTally, getChecklistProgress } from '../../lib/format.js';
import { ChecklistItemDue } from '../ChecklistItemDue.js';
import { ChecklistItemMarks } from '../ChecklistItemMarks.js';

export function ChecklistsSection({
  card,
  onError,
  onClearError,
  invalidateCardData,
}: {
  card: Card;
  onError: (err: unknown) => void;
  onClearError: () => void;
  invalidateCardData: () => Promise<void>;
}) {
  const { getAccessToken } = useAppAuth();
  const queryClient = useQueryClient();
  const cardId = card.id;

  const [newChecklistTitle, setNewChecklistTitle] = useState('');
  const {
    itemDrafts,
    setItemDrafts,
    pendingItemMarks,
    toggleItem,
    updateItemDueMutation,
    addChecklistItemMutation,
    deleteItemMutation,
  } = useChecklistMutations({
    cardId,
    invalidateCardData,
    onError,
    onClearError,
  });

  const createChecklistMutation = useMutation({
    mutationFn: (checklistTitle: string) =>
      createChecklist(getAccessToken, cardId, { title: checklistTitle }),
    onSuccess: (result) => {
      queryClient.setQueryData(['card', cardId], result.card);
      setNewChecklistTitle('');
      onClearError();
      void invalidateCardData();
    },
    onError,
  });

  const deleteChecklistMutation = useMutation({
    mutationFn: (checklistId: string) => deleteChecklist(getAccessToken, cardId, checklistId),
    onSuccess: (result) => {
      queryClient.setQueryData(['card', cardId], result.card);
      onClearError();
      void invalidateCardData();
    },
    onError,
  });

  const reorderItemsMutation = useMutation({
    mutationFn: ({ checklistId, itemIds }: { checklistId: string; itemIds: string[] }) =>
      reorderChecklistItems(getAccessToken, cardId, checklistId, { itemIds }),
    onMutate: async ({ checklistId, itemIds }) => {
      await queryClient.cancelQueries({ queryKey: ['card', cardId] });
      const previousCard = queryClient.getQueryData<Card>(['card', cardId]);
      if (previousCard) {
        queryClient.setQueryData<Card>(
          ['card', cardId],
          reorderChecklistItemsInCard(previousCard, checklistId, itemIds),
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

  const checklistProgress = getChecklistProgress({
    checklists: card.checklists.map((checklist) => ({
      ...checklist,
      items: checklist.items.map((item) => {
        const pending = pendingItemMarks[item.id];
        return pending === undefined ? item : { ...item, ...pending };
      }),
    })),
  });

  // Checklists
  return (
    <section
      aria-labelledby="checklists-heading"
      className="space-y-4 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs"
    >
      <div className="flex items-center justify-between">
        <h2 id="checklists-heading" className="text-sm font-semibold tracking-wide text-slate-600">
          <span className="uppercase">Checklists</span>
          {checklistProgress.total > 0 ? ` (${formatChecklistTally(checklistProgress)})` : ''}
        </h2>
      </div>

      {card.checklists.map((checklist) => {
        const displayedItems = checklist.items.map((item) => {
          const pending = pendingItemMarks[item.id];
          return pending === undefined ? item : { ...item, ...pending };
        });
        const tally = formatChecklistTally({
          checked: displayedItems.filter((item) => item.checked).length,
          declined: displayedItems.filter((item) => item.declined).length,
          total: displayedItems.length,
        });
        const draft = itemDrafts[checklist.id] ?? '';
        return (
          <div key={checklist.id} className="space-y-2.5 rounded-xl border border-slate-200 p-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-slate-900">
                {checklist.title}{' '}
                <span className="text-xs font-normal text-slate-500 tabular-nums">({tally})</span>
              </h3>
              <button
                type="button"
                onClick={() => deleteChecklistMutation.mutate(checklist.id)}
                className="min-h-9 rounded-lg px-2.5 text-xs font-medium text-rose-700 hover:bg-rose-50"
              >
                Delete checklist
              </button>
            </div>

            <ul className="space-y-1">
              {displayedItems.map((item, index) => {
                const isChecked = item.checked;
                const isDeclined = item.declined;
                const applyMarks = (marks: { checked: boolean; declined: boolean }) => {
                  toggleItem({
                    checklistId: checklist.id,
                    itemId: item.id,
                    checked: marks.checked,
                    declined: marks.declined,
                  });
                };
                const moveItem = (targetIndex: number) => {
                  const ids = displayedItems.map((entry) => entry.id);
                  const currentId = ids[index];
                  const targetId = ids[targetIndex];
                  if (currentId === undefined || targetId === undefined) {
                    return;
                  }
                  ids[index] = targetId;
                  ids[targetIndex] = currentId;
                  reorderItemsMutation.mutate({ checklistId: checklist.id, itemIds: ids });
                };
                return (
                  <li key={item.id} className="group/item flex items-center justify-between gap-2">
                    <div className="flex min-h-11 min-w-0 flex-1 items-center gap-2">
                      <ChecklistItemMarks
                        itemText={item.text}
                        checked={isChecked}
                        declined={isDeclined}
                        size="comfortable"
                        onChange={applyMarks}
                      />
                      <span className="min-w-0 flex-1 text-sm break-words text-slate-800">
                        {item.text}
                      </span>
                    </div>
                    <ChecklistItemDue
                      itemText={item.text}
                      due={item.due}
                      checked={isChecked}
                      size="comfortable"
                      onChange={(due) => {
                        updateItemDueMutation.mutate({
                          checklistId: checklist.id,
                          itemId: item.id,
                          due,
                        });
                      }}
                    />
                    {displayedItems.length > 1 ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          aria-label={`Move ${item.text} up`}
                          disabled={index === 0 || reorderItemsMutation.isPending}
                          onClick={() => moveItem(index - 1)}
                          className="min-h-11 min-w-9 rounded-lg px-2 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-40"
                        >
                          <span aria-hidden="true">↑</span>
                        </button>
                        <button
                          type="button"
                          aria-label={`Move ${item.text} down`}
                          disabled={
                            index === displayedItems.length - 1 || reorderItemsMutation.isPending
                          }
                          onClick={() => moveItem(index + 1)}
                          className="min-h-11 min-w-9 rounded-lg px-2 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-900 disabled:opacity-40"
                        >
                          <span aria-hidden="true">↓</span>
                        </button>
                      </div>
                    ) : null}
                    <button
                      type="button"
                      aria-label={`Delete item ${item.text}`}
                      onClick={() =>
                        deleteItemMutation.mutate({
                          checklistId: checklist.id,
                          itemId: item.id,
                        })
                      }
                      className="min-h-11 shrink-0 rounded-lg px-2.5 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-rose-700"
                    >
                      Remove
                    </button>
                  </li>
                );
              })}
            </ul>

            <form
              onSubmit={(event) => {
                event.preventDefault();
                const trimmed = draft.trim();
                if (trimmed) {
                  addChecklistItemMutation.mutate({ checklistId: checklist.id, text: trimmed });
                }
              }}
              className="flex gap-2 pt-1"
            >
              <input
                type="text"
                aria-label={`Add item to ${checklist.title}`}
                placeholder="Add checklist item…"
                value={draft}
                onChange={(event) =>
                  setItemDrafts((prev) => ({ ...prev, [checklist.id]: event.target.value }))
                }
                className="min-h-11 min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 text-sm"
              />
              <button
                type="submit"
                disabled={addChecklistItemMutation.isPending}
                className="min-h-11 shrink-0 rounded-xl border border-slate-300 bg-white px-3.5 text-xs font-semibold text-slate-800 hover:bg-slate-100"
              >
                Add
              </button>
            </form>
          </div>
        );
      })}

      <form
        onSubmit={(event) => {
          event.preventDefault();
          const trimmed = newChecklistTitle.trim();
          if (trimmed) {
            createChecklistMutation.mutate(trimmed);
          }
        }}
        className="flex gap-2"
      >
        <input
          type="text"
          aria-label="New checklist title"
          placeholder="New checklist title…"
          value={newChecklistTitle}
          onChange={(event) => setNewChecklistTitle(event.target.value)}
          className="min-h-11 min-w-0 flex-1 rounded-xl border border-slate-300 bg-white px-3 text-sm"
        />
        <button
          type="submit"
          disabled={createChecklistMutation.isPending}
          className="min-h-11 shrink-0 rounded-xl bg-slate-900 px-4 text-xs font-semibold text-white hover:bg-slate-800"
        >
          Add checklist
        </button>
      </form>
    </section>
  );
}
