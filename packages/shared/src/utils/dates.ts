import { DateTime } from 'luxon';
import type { Card, CardStatus } from '../schemas/card.js';
import {
  isIsoDateOnly,
  isLegacyMidnightUtcDateOnly,
  isValidIanaTimezone,
} from '../schemas/common.js';

export interface DueCardLike {
  due: string | null;
  dueHasTime?: boolean;
  status?: CardStatus;
  archived?: boolean;
}

function assertValidTimezone(tz: string): void {
  if (!isValidIanaTimezone(tz)) {
    throw new Error(`Invalid IANA timezone: ${tz}`);
  }
}

function toLuxonDateTime(input: Date | string, zone: string): DateTime {
  const dt =
    input instanceof Date
      ? DateTime.fromJSDate(input, { zone })
      : DateTime.fromISO(input, { zone });

  if (!dt.isValid) {
    throw new Error(`Invalid date/time input: ${String(input)}`);
  }

  return dt;
}

/**
 * Resolves a card's effective due instant as a UTC Date.
 * Date-only dues (dueHasTime === false) evaluate to 23:59:59 local time in `tz`.
 */
export function resolveEffectiveDueInstant(dueIso: string, dueHasTime: boolean, tz: string): Date {
  assertValidTimezone(tz);

  const parsed = DateTime.fromISO(dueIso, { setZone: true });
  if (!parsed.isValid) {
    throw new Error(`Invalid due ISO date/time: ${dueIso}`);
  }

  if (dueHasTime && !isIsoDateOnly(dueIso)) {
    return parsed.toUTC().toJSDate();
  }

  // Read the calendar date without shifting across UTC offsets so YYYY-MM-DD
  // always evaluates to 23:59:59 on that exact local calendar day in `tz`.
  const localEndOfDay = DateTime.fromObject(
    {
      year: parsed.year,
      month: parsed.month,
      day: parsed.day,
      hour: 23,
      minute: 59,
      second: 59,
      millisecond: 0,
    },
    { zone: tz },
  );

  if (!localEndOfDay.isValid) {
    throw new Error(`Unable to resolve due date in timezone ${tz}: ${dueIso}`);
  }

  return localEndOfDay.toJSDate();
}

/**
 * Returns true if an open, non-archived card's effective due instant is strictly before `now`.
 */
export function isOverdue(card: DueCardLike, now: Date | string, tz: string): boolean {
  assertValidTimezone(tz);

  if (!card.due || card.archived === true || card.status === 'done') {
    return false;
  }

  const nowDt = toLuxonDateTime(now, tz);
  const effectiveDue = resolveEffectiveDueInstant(card.due, Boolean(card.dueHasTime), tz);
  return nowDt.toMillis() > effectiveDue.getTime();
}

/**
 * Returns true if an open, non-archived card is not yet overdue and its effective due
 * falls within `windowDays` (default 2) of `now` in `tz`.
 */
export function isDueSoon(
  card: DueCardLike,
  now: Date | string,
  tz: string,
  windowDays = 2,
): boolean {
  assertValidTimezone(tz);

  if (!Number.isFinite(windowDays) || windowDays < 0) {
    throw new RangeError('windowDays must be a non-negative finite number');
  }

  if (!card.due || card.archived === true || card.status === 'done') {
    return false;
  }

  const nowInTz = toLuxonDateTime(now, tz);
  const hasTime = Boolean(card.dueHasTime);
  const effectiveDueMs = resolveEffectiveDueInstant(card.due, hasTime, tz).getTime();

  if (nowInTz.toMillis() > effectiveDueMs) {
    return false;
  }

  const horizon = hasTime
    ? nowInTz.plus({ days: windowDays })
    : nowInTz.plus({ days: windowDays }).set({
        hour: 23,
        minute: 59,
        second: 59,
        millisecond: 0,
      });

  return effectiveDueMs <= horizon.toMillis();
}

/**
 * Extracts the `YYYY-MM-DD` calendar date for a due value in `tz`.
 * Both plain `YYYY-MM-DD` strings and legacy `YYYY-MM-DDT00:00:00.000Z` date-only
 * dues preserve their calendar date without shifting to the previous local evening.
 */
export function extractDueCalendarDate(due: string, dueHasTime: boolean, tz: string): string {
  assertValidTimezone(tz);

  const trimmed = due.trim();
  if (isIsoDateOnly(trimmed) || (!dueHasTime && isLegacyMidnightUtcDateOnly(trimmed))) {
    return trimmed.slice(0, 10);
  }

  const parsed = DateTime.fromISO(trimmed, { setZone: true });
  if (!parsed.isValid) {
    throw new Error(`Invalid due ISO date/time: ${due}`);
  }

  if (!dueHasTime) {
    return `${String(parsed.year).padStart(4, '0')}-${String(parsed.month).padStart(2, '0')}-${String(parsed.day).padStart(2, '0')}`;
  }

  const zoned = parsed.setZone(tz);
  const isoDate = zoned.toISODate();
  if (!isoDate) {
    throw new Error(`Unable to resolve due date in timezone ${tz}: ${due}`);
  }
  return isoDate;
}

/**
 * Resolves a date-only or datetime input into the stored instant.
 * `YYYY-MM-DD` becomes 09:00:00 in `tz`, then a UTC ISO timestamp.
 * A datetime is stored as given.
 */
function resolveHouseholdMorningIso(
  raw: string | null,
  tz: string,
  fieldName: string,
): string | null {
  assertValidTimezone(tz);
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (isIsoDateOnly(trimmed)) {
    const [yearStr, monthStr, dayStr] = trimmed.split('-');
    const localMorning = DateTime.fromObject(
      {
        year: Number(yearStr),
        month: Number(monthStr),
        day: Number(dayStr),
        hour: 9,
        minute: 0,
        second: 0,
        millisecond: 0,
      },
      { zone: tz },
    );
    if (!localMorning.isValid) {
      throw new Error(`Unable to resolve ${fieldName} date in timezone ${tz}: ${raw}`);
    }
    return localMorning.toUTC().toISO();
  }
  return trimmed;
}

/**
 * Resolves a check-back input into a UTC ISO timestamp. Date-only `YYYY-MM-DD`
 * values resolve to 09:00:00 local time in `tz`.
 */
export function resolveCheckBackAtIso(raw: string | null, tz: string): string | null {
  return resolveHouseholdMorningIso(raw, tz, 'checkBackAt');
}

/**
 * Resolves `actionableFrom` the same way as `checkBackAt`. Null means the card
 * is actionable now. A future instant tells focus picks to wait.
 */
export function resolveActionableFromIso(raw: string | null, tz: string): string | null {
  return resolveHouseholdMorningIso(raw, tz, 'actionableFrom');
}

/**
 * A card is deferred while `deferUntil` is set and strictly after `now`.
 * An elapsed or exact wake-up instant is not deferred.
 */
export function isCardDeferred(card: Pick<Card, 'deferUntil'>, now: Date): boolean {
  if (card.deferUntil === null) {
    return false;
  }

  const deferredUntil = DateTime.fromISO(card.deferUntil, { setZone: true });
  if (!deferredUntil.isValid) {
    throw new Error(`Invalid deferUntil ISO date/time: ${card.deferUntil}`);
  }

  return deferredUntil.toMillis() > now.getTime();
}
