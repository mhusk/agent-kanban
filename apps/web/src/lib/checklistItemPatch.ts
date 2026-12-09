import {
  applyChecklistDueRollup,
  resolveChecklistItemMarks,
  type Card,
  type ChecklistItem,
} from '@agent-kanban/shared';

function applyItemPatch(
  item: ChecklistItem,
  patch: Partial<Pick<ChecklistItem, 'checked' | 'declined' | 'due'>>,
): ChecklistItem {
  const markPatch: { checked?: boolean; declined?: boolean } = {};
  if (patch.checked !== undefined) {
    markPatch.checked = patch.checked;
  }
  if (patch.declined !== undefined) {
    markPatch.declined = patch.declined;
  }
  const marks =
    patch.checked !== undefined || patch.declined !== undefined
      ? resolveChecklistItemMarks(item, markPatch)
      : { checked: item.checked, declined: item.declined };
  return {
    ...item,
    checked: marks.checked,
    declined: marks.declined,
    ...(patch.due !== undefined ? { due: patch.due } : {}),
  };
}

export function patchChecklistItem(
  card: Card,
  checklistId: string,
  itemId: string,
  patch: Partial<Pick<ChecklistItem, 'checked' | 'declined' | 'due'>>,
): Card {
  const nextChecklists = card.checklists.map((checklist) =>
    checklist.id === checklistId
      ? {
          ...checklist,
          items: checklist.items.map((item) =>
            item.id === itemId ? applyItemPatch(item, patch) : item,
          ),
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
