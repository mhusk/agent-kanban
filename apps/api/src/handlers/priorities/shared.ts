import { AppError } from '../../lib/errors.js';
import { dedupeStrings } from '../cards.js';

export const BULK_TRACKED_DIFF_FIELDS = [
  'status',
  'tags',
  'due',
  'dueFirm',
  'dueHasTime',
  'archived',
  'assignedUserIds',
  'awareUserIds',
  'visibleToUserIds',
  'pinned',
  'sortOrder',
  'nextActionAt',
  'nextActionReason',
  'deferUntil',
  'followUpAt',
  'checkBackAt',
  'actionableFrom',
  'waitingOn',
  'priorityScore',
  'priorityReason',
  'priorityEscalation',
] as const;

export const RECURRING_BULK_DONE_MESSAGE =
  'Recurring cards cannot be marked done with PATCH /api/cards/bulk. Use POST /api/cards/bulk/complete.';

export function applyMembershipDelta(
  existing: readonly string[],
  replace: readonly string[] | undefined,
  add: readonly string[] | undefined,
  remove: readonly string[] | undefined,
): string[] {
  let next = replace !== undefined ? dedupeStrings(replace) : [...existing];
  if (add !== undefined && add.length > 0) {
    next = dedupeStrings([...next, ...add]);
  }
  if (remove !== undefined && remove.length > 0) {
    const removeSet = new Set(remove);
    next = next.filter((id) => !removeSet.has(id));
  }
  return next;
}

export function latestIso(timestamps: readonly string[]): string {
  let latest = timestamps[0] ?? new Date().toISOString();
  for (const timestamp of timestamps) {
    if (timestamp > latest) {
      latest = timestamp;
    }
  }
  return latest;
}

export function assertUniqueCardIds(cardIds: readonly string[]): void {
  const seen = new Set<string>();
  for (const id of cardIds) {
    if (seen.has(id)) {
      throw new AppError(400, 'VALIDATION_ERROR', `Duplicate cardId "${id}" in bulk payload`);
    }
    seen.add(id);
  }
}
