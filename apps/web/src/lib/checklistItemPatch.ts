import { applyChecklistDueRollup, type Card, type ChecklistItem } from '@agent-kanban/shared';

export function patchChecklistItem(
  card: Card,
  checklistId: string,
  itemId: string,
  patch: Partial<Pick<ChecklistItem, 'checked' | 'due'>>,
): Card {
  const nextChecklists = card.checklists.map((checklist) =>
    checklist.id === checklistId
      ? {
          ...checklist,
          items: checklist.items.map((item) => (item.id === itemId ? { ...item, ...patch } : item)),
        }
      : checklist,
  );
  const rolled = applyChecklistDueRollup(
    card.checklists,
    nextChecklists,
    card.due,
    card.dueHasTime,
    { dueFirm: card.dueFirm },
  );
  const dueChanged = rolled.due !== card.due || rolled.dueHasTime !== card.dueHasTime;
  return {
    ...card,
    checklists: nextChecklists,
    due: rolled.due,
    dueHasTime: rolled.dueHasTime,
    dueSoonNotifiedAt: dueChanged ? null : card.dueSoonNotifiedAt,
    overdueNotifiedAt: dueChanged ? null : card.overdueNotifiedAt,
  };
}
