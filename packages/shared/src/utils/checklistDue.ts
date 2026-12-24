import type { Checklist } from '../schemas/card.js';

export interface ChecklistDueRollup {
  due: string | null;
  dueHasTime: boolean;
}

function itemDue(item: { due?: string | null }): string | null {
  return item.due ?? null;
}

function dueCalendarDay(due: string): string | null {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(due.trim());
  return match?.[1] ?? null;
}

/**
 * A date-only card due that already equals the previous earliest open item
 * date was written by this rollup. There is no stored source flag, so a
 * hand-set date-only due that happens to match that day is treated the same.
 */
function isRollupOwnedDue(
  currentDue: string | null,
  currentDueHasTime: boolean,
  previousEarliest: string | null,
): boolean {
  if (currentDue === null || currentDueHasTime || previousEarliest === null) {
    return false;
  }
  return dueCalendarDay(currentDue) === previousEarliest;
}

/**
 * Earliest calendar date among unchecked checklist items that have a date.
 * Comparison is chronological because the values are `YYYY-MM-DD`.
 */
export function earliestOpenChecklistDue(checklists: readonly Checklist[]): string | null {
  let earliest: string | null = null;
  for (const checklist of checklists) {
    for (const item of checklist.items) {
      const due = itemDue(item);
      if (item.checked || due === null) {
        continue;
      }
      if (earliest === null || due < earliest) {
        earliest = due;
      }
    }
  }
  return earliest;
}

/**
 * Card due follows the earliest open checklist item date only when that due
 * is empty or was itself written by this rollup.
 *
 * A firm due stays put. Any other existing card due stays put unless it is
 * date-only and its calendar day already equals the previous earliest open
 * item date (see `isRollupOwnedDue`). An empty due is filled. A rollup-owned
 * due keeps moving, and clears when the last open dated item is gone.
 */
export function applyChecklistDueRollup(
  previousChecklists: readonly Checklist[],
  nextChecklists: readonly Checklist[],
  currentDue: string | null,
  currentDueHasTime: boolean,
  options?: { dueFirm?: boolean },
): ChecklistDueRollup {
  const dueFirm = options?.dueFirm ?? false;
  const previousEarliest = earliestOpenChecklistDue(previousChecklists);
  const nextEarliest = earliestOpenChecklistDue(nextChecklists);
  const keepCardDue =
    currentDue !== null &&
    (dueFirm || !isRollupOwnedDue(currentDue, currentDueHasTime, previousEarliest));

  if (keepCardDue) {
    return { due: currentDue, dueHasTime: currentDueHasTime };
  }
  if (nextEarliest !== null) {
    return { due: nextEarliest, dueHasTime: false };
  }
  if (previousEarliest !== null) {
    return { due: null, dueHasTime: false };
  }
  return { due: currentDue, dueHasTime: currentDueHasTime };
}
