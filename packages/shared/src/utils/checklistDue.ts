import { DateTime } from 'luxon';
import type { Checklist, Recurrence, RecurrenceUnit } from '../schemas/card.js';
import {
  isIsoDateOnly,
  isLegacyMidnightUtcDateOnly,
  isValidIanaTimezone,
} from '../schemas/common.js';
import { clearChecklistItemMarks } from './checklistItem.js';
import { computeNextDueDate } from './recurrence.js';

export interface ChecklistDueRollup {
  due: string | null;
  dueHasTime: boolean;
}

export type ChecklistDateShift =
  | {
      type: 'interval';
      every: number;
      unit: RecurrenceUnit;
      timezone: string;
    }
  | {
      type: 'days';
      days: number;
      timezone: string;
    };

export interface RecurringChecklistReset {
  checklists: Checklist[];
  due: string;
  dueHasTime: boolean;
}

function assertTimezone(timezone: string): void {
  if (!isValidIanaTimezone(timezone)) {
    throw new Error(`Invalid IANA timezone: ${timezone}`);
  }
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

function earliestChecklistItemDue(checklists: readonly Checklist[]): string | null {
  let earliest: string | null = null;
  for (const checklist of checklists) {
    for (const item of checklist.items) {
      const due = itemDue(item);
      if (due === null) {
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

function calendarDate(iso: string, timezone: string, hasTime: boolean): DateTime {
  const usePrefix = hasTime === false || isIsoDateOnly(iso) || isLegacyMidnightUtcDateOnly(iso);
  if (usePrefix) {
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
    if (!match) {
      throw new Error(`Invalid calendar date: ${iso}`);
    }
    const local = DateTime.fromObject(
      {
        year: Number(match[1]),
        month: Number(match[2]),
        day: Number(match[3]),
      },
      { zone: timezone },
    );
    if (!local.isValid) {
      throw new Error(`Invalid calendar date: ${iso}`);
    }
    return local.startOf('day');
  }

  const instant = DateTime.fromISO(iso, { zone: timezone });
  if (!instant.isValid) {
    throw new Error(`Invalid date/time input: ${iso}`);
  }
  return instant.startOf('day');
}

function calendarDaysBetween(
  fromIso: string,
  fromHasTime: boolean,
  toIso: string,
  toHasTime: boolean,
  timezone: string,
): number {
  const from = calendarDate(fromIso, timezone, fromHasTime);
  const to = calendarDate(toIso, timezone, toHasTime);
  return Math.round(to.diff(from, 'days').days);
}

function shiftDate(
  date: string,
  timezone: string,
  plus: { days?: number; weeks?: number; months?: number },
): string {
  assertTimezone(timezone);
  const parsed = DateTime.fromISO(date, { zone: timezone });
  if (!parsed.isValid) {
    throw new Error(`Invalid calendar date: ${date}`);
  }
  const shifted = parsed.plus(plus);
  if (!shifted.isValid) {
    throw new Error('Failed to shift checklist item date');
  }
  const iso = shifted.toISODate();
  if (!iso) {
    throw new Error('Failed to shift checklist item date');
  }
  return iso;
}

function intervalPlus(
  unit: RecurrenceUnit,
  every: number,
): { days?: number; weeks?: number; months?: number } {
  switch (unit) {
    case 'days':
      return { days: every };
    case 'weeks':
      return { weeks: every };
    case 'months':
      return { months: every };
    default: {
      const neverUnit: never = unit;
      throw new Error(`Unsupported recurrence unit: ${String(neverUnit)}`);
    }
  }
}

function shiftPlus(shift: ChecklistDateShift): { days?: number; weeks?: number; months?: number } {
  switch (shift.type) {
    case 'interval':
      return intervalPlus(shift.unit, shift.every);
    case 'days':
      return { days: shift.days };
    default: {
      const neverShift: never = shift;
      throw new Error(`Unsupported checklist date shift: ${String(neverShift)}`);
    }
  }
}

export function shiftChecklistItemDates(
  checklists: readonly Checklist[],
  shift: ChecklistDateShift,
): Checklist[] {
  const plus = shiftPlus(shift);

  return checklists.map((checklist) => ({
    ...checklist,
    items: checklist.items.map((item) => {
      const due = itemDue(item);
      if (due === null) {
        return { ...item, due: null };
      }
      return { ...item, due: shiftDate(due, shift.timezone, plus) };
    }),
  }));
}

function uncheckChecklists(checklists: readonly Checklist[]): Checklist[] {
  return checklists.map((checklist) => ({
    ...checklist,
    items: checklist.items.map((item) => clearChecklistItemMarks(item)),
  }));
}

function hasChecklistItemDue(checklists: readonly Checklist[]): boolean {
  return earliestChecklistItemDue(checklists) !== null;
}

/**
 * Repeating completion. Items with no dates keep today's card due advance.
 * Dated items move forward by the card's step, then the card due date becomes
 * the earliest of those dates.
 */
export function applyRecurringChecklistReset(input: {
  checklists: readonly Checklist[];
  recurrence: Recurrence;
  completedAt: Date | string;
  currentDue: string | null;
  dueHasTime: boolean;
  defaultTimezone?: string;
}): RecurringChecklistReset {
  const timezone = input.recurrence.timezone ?? input.defaultTimezone ?? 'UTC';
  if (!hasChecklistItemDue(input.checklists)) {
    return {
      checklists: uncheckChecklists(input.checklists),
      due: computeNextDueDate(
        input.recurrence,
        input.completedAt,
        input.currentDue,
        input.defaultTimezone ?? 'UTC',
        { dueHasTime: input.dueHasTime },
      ),
      dueHasTime: input.dueHasTime,
    };
  }

  let shifted: Checklist[];
  if (input.recurrence.type === 'interval_after_completion') {
    shifted = shiftChecklistItemDates(input.checklists, {
      type: 'interval',
      every: input.recurrence.every,
      unit: input.recurrence.unit,
      timezone,
    });
  } else if (input.recurrence.type === 'cron') {
    const anchor = input.currentDue ?? earliestChecklistItemDue(input.checklists);
    if (anchor === null) {
      throw new Error('Checklist item due date is missing');
    }
    const anchorHasTime = input.currentDue === null ? false : input.dueHasTime;
    const nextDue = computeNextDueDate(
      input.recurrence,
      input.completedAt,
      anchor,
      input.defaultTimezone ?? 'UTC',
      { dueHasTime: anchorHasTime },
    );
    const days = calendarDaysBetween(anchor, anchorHasTime, nextDue, true, timezone);
    shifted = shiftChecklistItemDates(input.checklists, {
      type: 'days',
      days,
      timezone,
    });
  } else {
    const neverRecurrence: never = input.recurrence;
    throw new Error(`Unsupported recurrence: ${String(neverRecurrence)}`);
  }

  const checklists = uncheckChecklists(shifted);
  const due = earliestOpenChecklistDue(checklists);
  if (due === null) {
    throw new Error('Checklist item due date is missing');
  }
  return { checklists, due, dueHasTime: false };
}
