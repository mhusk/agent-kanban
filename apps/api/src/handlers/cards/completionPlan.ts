import {
  CardSchema,
  syncLegacyResurfaceFields,
  type Card,
  type Checklist,
  type FieldDiff,
} from '@agent-kanban/shared';
import {
  applyRecurringChecklistReset,
  computeRecurrenceDeferUntil,
} from '@agent-kanban/shared/server';
import { AppError } from '../../lib/errors.js';
import { computeFieldDiff } from '../../services/activity.js';
import { nextMonotonicIso } from './deps.js';

export interface PlannedCompletion {
  existing: Card;
  nextCard: Card;
  recurringReset: boolean;
  nowIso: string;
}

const NON_RECURRING_COMPLETION_DIFF_FIELDS = [
  'status',
  'pinned',
  'sortOrder',
  'nextActionAt',
  'nextActionReason',
  'deferUntil',
  'followUpAt',
  'checkBackAt',
  'actionableFrom',
  'waitingOn',
  'lastCompletedAt',
] as const;

const RECURRING_COMPLETION_DIFF_FIELDS = [
  'status',
  'due',
  'priorityScore',
  'priorityReason',
  'priorityEscalation',
  'checklists',
  'pinned',
  'sortOrder',
  'nextActionAt',
  'nextActionReason',
  'deferUntil',
  'followUpAt',
  'checkBackAt',
  'actionableFrom',
  'waitingOn',
  'lastCompletedAt',
] as const;

export function planCardCompletion(
  existing: Card,
  now: Date,
  householdTimezone: string,
): PlannedCompletion {
  const nowIso = nextMonotonicIso(existing.updatedAt, now);

  if (existing.recurrence === null) {
    const legacy = syncLegacyResurfaceFields(null, null);
    const nextCard = CardSchema.parse({
      ...existing,
      status: 'done',
      pinned: false,
      sortOrder: null,
      nextActionAt: null,
      nextActionReason: null,
      ...legacy,
      waitingOn: null,
      checkBackNotifiedAt: null,
      lastCompletedAt: nowIso,
      enteredStatusAt: existing.status !== 'done' ? nowIso : existing.enteredStatusAt,
      lastTouchedAt: nowIso,
      updatedAt: nowIso,
    });
    return { existing, nextCard, recurringReset: false, nowIso };
  }

  let resetChecklists: Checklist[];
  let nextDue: string;
  let nextDueHasTime: boolean;
  try {
    const reset = applyRecurringChecklistReset({
      checklists: existing.checklists,
      recurrence: existing.recurrence,
      completedAt: nowIso,
      currentDue: existing.due,
      dueHasTime: existing.dueHasTime,
      defaultTimezone: householdTimezone,
    });
    resetChecklists = reset.checklists;
    nextDue = reset.due;
    nextDueHasTime = reset.dueHasTime;
  } catch (error) {
    throw new AppError(
      400,
      'INVALID_RECURRENCE',
      error instanceof Error ? error.message : 'Invalid card recurrence rule',
    );
  }

  let deferUntil: string | null;
  try {
    deferUntil = computeRecurrenceDeferUntil(
      existing.recurrence,
      nextDue,
      nowIso,
      householdTimezone,
      { dueHasTime: nextDueHasTime },
    );
  } catch (error) {
    throw new AppError(
      400,
      'INVALID_RECURRENCE',
      error instanceof Error ? error.message : 'Invalid card recurrence rule',
    );
  }

  const nextActionReason = deferUntil !== null ? ('deferred' as const) : null;
  const legacy = syncLegacyResurfaceFields(deferUntil, nextActionReason);
  const nextCard = CardSchema.parse({
    ...existing,
    status: 'todo',
    due: nextDue,
    dueHasTime: nextDueHasTime,
    checklists: resetChecklists,
    priorityScore: null,
    priorityReason: null,
    priorityEscalation: 'auto',
    priorityEscalatedNotifiedAt: null,
    pinned: false,
    sortOrder: null,
    nextActionAt: deferUntil,
    nextActionReason,
    ...legacy,
    waitingOn: null,
    checkBackNotifiedAt: null,
    lastCompletedAt: nowIso,
    dueSoonNotifiedAt: null,
    overdueNotifiedAt: null,
    enteredStatusAt: nowIso,
    lastTouchedAt: nowIso,
    updatedAt: nowIso,
  });

  return { existing, nextCard, recurringReset: true, nowIso };
}

export function computeCompletionDiff(
  plan: Pick<PlannedCompletion, 'existing' | 'nextCard' | 'recurringReset'>,
): Record<string, FieldDiff> {
  const fields = plan.recurringReset
    ? RECURRING_COMPLETION_DIFF_FIELDS
    : NON_RECURRING_COMPLETION_DIFF_FIELDS;
  const diff = computeFieldDiff(plan.existing, plan.nextCard, fields);
  if (plan.recurringReset) {
    // Always record completed due -> next due on recurring completions even if unchanged.
    diff.due = {
      from: plan.existing.due,
      to: plan.nextCard.due,
    };
  }
  return diff;
}
