import { ZodIssueCode, type RefinementCtx } from 'zod';

export interface ChecklistItemMarks {
  checked: boolean;
  declined: boolean;
}

export interface ChecklistItemMarkPatch {
  checked?: boolean;
  declined?: boolean;
}

export const CHECKLIST_MARKS_CONFLICT_MESSAGE = 'checked and declined cannot both be true';

export function rejectConflictingChecklistMarks(
  value: { checked?: boolean; declined?: boolean },
  ctx: RefinementCtx,
): void {
  if (value.checked === true && value.declined === true) {
    ctx.addIssue({
      code: ZodIssueCode.custom,
      message: CHECKLIST_MARKS_CONFLICT_MESSAGE,
      path: ['declined'],
    });
  }
}

/**
 * Apply a checklist mark patch.
 * `checked: true` is yes and clears no. `checked: false` clears yes and leaves no.
 * `declined: true` is no and clears yes. `declined: false` clears no and leaves yes.
 * A patch that sends both fields stores that pair. Both true is rejected.
 */
export function resolveChecklistItemMarks(
  previous: ChecklistItemMarks,
  patch: ChecklistItemMarkPatch,
): ChecklistItemMarks {
  if (patch.checked === true && patch.declined === true) {
    throw new Error(CHECKLIST_MARKS_CONFLICT_MESSAGE);
  }

  if (patch.checked !== undefined && patch.declined !== undefined) {
    return { checked: patch.checked, declined: patch.declined };
  }
  if (patch.checked === true) {
    return { checked: true, declined: false };
  }
  if (patch.checked === false) {
    return { checked: false, declined: previous.declined };
  }
  if (patch.declined === true) {
    return { checked: false, declined: true };
  }
  if (patch.declined === false) {
    return { checked: previous.checked, declined: false };
  }
  return { checked: previous.checked, declined: previous.declined };
}

export function clearChecklistItemMarks<T extends ChecklistItemMarks>(item: T): T {
  return { ...item, checked: false, declined: false };
}
