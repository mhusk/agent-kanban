import { DateTime } from 'luxon';
import type { Card, CardStatus, NextActionReason } from '../schemas/card.js';
import {
  isIsoDateOnly,
  isLegacyMidnightUtcDateOnly,
  isValidIanaTimezone,
  isValidIsoDateOnly,
} from '../schemas/common.js';

export interface DueCardLike {
  due: string | null;
  dueHasTime?: boolean;
  status?: CardStatus;
  archived?: boolean;
}

const MAX_END_OF_DAY_CACHE_SIZE = 512;
const STRICT_ISO_DATETIME_REGEX =
  /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

const calendarDateFormatters = new Map<string, Intl.DateTimeFormat>();
const localEndOfDayMsCache = new Map<string, number>();

function assertValidTimezone(tz: string): void {
  if (!isValidIanaTimezone(tz)) {
    throw new Error(`Invalid IANA timezone: ${tz}`);
  }
}

function getCalendarDateFormatter(tz: string): Intl.DateTimeFormat {
  let formatter = calendarDateFormatters.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    calendarDateFormatters.set(tz, formatter);
  }
  return formatter;
}

/**
 * Formats an epoch millisecond instant as `YYYY-MM-DD` in the given validated IANA timezone.
 */
export function formatCalendarDateInZone(ms: number, tz: string): string {
  const parts = getCalendarDateFormatter(tz).formatToParts(new Date(ms));
  let year = '';
  let month = '';
  let day = '';
  for (const part of parts) {
    if (part.type === 'year') {
      year = part.value;
    } else if (part.type === 'month') {
      month = part.value;
    } else if (part.type === 'day') {
      day = part.value;
    }
  }
  return `${year.padStart(4, '0')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

/**
 * Strictly parses standard ISO-8601 date-time strings with explicit offset into epoch ms.
 * Returns null for non-matching or invalid inputs so callers can fall back to Luxon or throw.
 */
export function parseIsoInstantMs(value: string): number | null {
  const trimmed = value.trim();
  const match = STRICT_ISO_DATETIME_REGEX.exec(trimmed);
  if (!match) {
    return null;
  }
  const datePart = match[1]!;
  if (!isValidIsoDateOnly(datePart)) {
    return null;
  }
  const hour = Number(match[2]);
  const minute = Number(match[3]);
  const second = match[4] !== undefined ? Number(match[4]) : 0;
  if (hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  if (match[6] !== undefined && match[7] !== undefined) {
    const offsetHour = Number(match[6]);
    const offsetMinute = Number(match[7]);
    if (offsetHour > 23 || offsetMinute > 59) {
      return null;
    }
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function getLocalEndOfDayMs(calendarDate: string, tz: string): number {
  const key = `${tz}\0${calendarDate}`;
  const cached = localEndOfDayMsCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const [yearStr, monthStr, dayStr] = calendarDate.split('-');
  const localEndOfDay = DateTime.fromObject(
    {
      year: Number(yearStr),
      month: Number(monthStr),
      day: Number(dayStr),
      hour: 23,
      minute: 59,
      second: 59,
      millisecond: 0,
    },
    { zone: tz },
  );

  if (!localEndOfDay.isValid) {
    throw new Error(`Unable to resolve due date in timezone ${tz}: ${calendarDate}`);
  }

  const ms = localEndOfDay.toMillis();
  if (localEndOfDayMsCache.size >= MAX_END_OF_DAY_CACHE_SIZE) {
    const oldestKey = localEndOfDayMsCache.keys().next().value;
    if (oldestKey !== undefined) {
      localEndOfDayMsCache.delete(oldestKey);
    }
  }
  localEndOfDayMsCache.set(key, ms);
  return ms;
}

function addCalendarDays(isoDate: string, days: number): string {
  const [yearStr, monthStr, dayStr] = isoDate.split('-');
  const shifted = new Date(Date.UTC(Number(yearStr), Number(monthStr) - 1, Number(dayStr) + days));
  const year = String(shifted.getUTCFullYear()).padStart(4, '0');
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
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

function resolveNowMs(now: Date | string, tz: string): number {
  if (now instanceof Date) {
    const ms = now.getTime();
    if (!Number.isFinite(ms)) {
      throw new Error(`Invalid date/time input: ${String(now)}`);
    }
    return ms;
  }
  const fastMs = parseIsoInstantMs(now);
  if (fastMs !== null) {
    return fastMs;
  }
  return toLuxonDateTime(now, tz).toMillis();
}

/**
 * Resolves a card's effective due instant as a UTC Date.
 * Date-only dues (dueHasTime === false) evaluate to 23:59:59 local time in `tz`.
 */
export function resolveEffectiveDueInstant(dueIso: string, dueHasTime: boolean, tz: string): Date {
  assertValidTimezone(tz);

  const trimmed = dueIso.trim();
  const isDateOnly = isIsoDateOnly(trimmed);

  if (dueHasTime && !isDateOnly) {
    const fastMs = parseIsoInstantMs(trimmed);
    if (fastMs !== null) {
      return new Date(fastMs);
    }
    const parsed = DateTime.fromISO(dueIso, { setZone: true });
    if (!parsed.isValid) {
      throw new Error(`Invalid due ISO date/time: ${dueIso}`);
    }
    return parsed.toUTC().toJSDate();
  }

  if (isDateOnly) {
    return new Date(getLocalEndOfDayMs(trimmed, tz));
  }

  if (parseIsoInstantMs(trimmed) !== null) {
    return new Date(getLocalEndOfDayMs(trimmed.slice(0, 10), tz));
  }

  const parsed = DateTime.fromISO(dueIso, { setZone: true });
  if (!parsed.isValid) {
    throw new Error(`Invalid due ISO date/time: ${dueIso}`);
  }

  // Read the calendar date without shifting across UTC offsets so YYYY-MM-DD
  // always evaluates to 23:59:59 on that exact local calendar day in `tz`.
  const calendarDate = `${String(parsed.year).padStart(4, '0')}-${String(parsed.month).padStart(2, '0')}-${String(parsed.day).padStart(2, '0')}`;
  return new Date(getLocalEndOfDayMs(calendarDate, tz));
}

/**
 * Returns true if an open, non-archived card's effective due instant is strictly before `now`.
 */
export function isOverdue(card: DueCardLike, now: Date | string, tz: string): boolean {
  assertValidTimezone(tz);

  if (!card.due || card.archived === true || card.status === 'done') {
    return false;
  }

  const nowMs = resolveNowMs(now, tz);
  const effectiveDue = resolveEffectiveDueInstant(card.due, Boolean(card.dueHasTime), tz);
  return nowMs > effectiveDue.getTime();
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

  const hasTime = Boolean(card.dueHasTime);
  const effectiveDueMs = resolveEffectiveDueInstant(card.due, hasTime, tz).getTime();

  const fastNowMs =
    now instanceof Date
      ? Number.isFinite(now.getTime())
        ? now.getTime()
        : null
      : parseIsoInstantMs(now);

  if (!hasTime && fastNowMs !== null && Number.isInteger(windowDays)) {
    if (fastNowMs > effectiveDueMs) {
      return false;
    }
    const todayDate = formatCalendarDateInZone(fastNowMs, tz);
    const horizonDate = addCalendarDays(todayDate, windowDays);
    return effectiveDueMs <= getLocalEndOfDayMs(horizonDate, tz);
  }

  const nowInTz = toLuxonDateTime(now, tz);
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

  if (dueHasTime) {
    const fastMs = parseIsoInstantMs(trimmed);
    if (fastMs !== null) {
      return formatCalendarDateInZone(fastMs, tz);
    }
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
 * Resolves a relative calendar day offset (`0 = today`, `1 = tomorrow`) in `tz`
 * to a `YYYY-MM-DD` string without DST drift.
 */
export function resolveRelativeCalendarDate(daysFromToday: number, now: Date, tz: string): string {
  assertValidTimezone(tz);
  if (!Number.isInteger(daysFromToday) || daysFromToday < 0 || daysFromToday > 3650) {
    throw new RangeError('daysFromToday must be an integer between 0 and 3650');
  }
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs)) {
    throw new Error(`Invalid date/time input: ${String(now)}`);
  }
  const today = formatCalendarDateInZone(nowMs, tz);
  return addCalendarDays(today, daysFromToday);
}

/**
 * Resolves a relative day offset (`0 = today`, `2 = 2 days out`) to 09:00:00 local time
 * in `tz`, serialized as a canonical UTC ISO timestamp.
 */
export function resolveRelativeHouseholdMorningIso(
  daysFromToday: number,
  now: Date,
  tz: string,
): string {
  const calendarDate = resolveRelativeCalendarDate(daysFromToday, now, tz);
  const resolved = resolveHouseholdMorningIso(calendarDate, tz, 'nextActionInDays');
  if (!resolved) {
    throw new Error(`Unable to resolve relative date in timezone ${tz}: ${daysFromToday}`);
  }
  return resolved;
}

/**
 * Resolves `nextActionAt` into a canonical UTC ISO timestamp.
 * Date-only `YYYY-MM-DD` values resolve to 09:00:00 local time in `tz`.
 * Explicit ISO datetimes with offset are converted to canonical UTC ISO.
 */
export function resolveNextActionAtIso(raw: string | null, tz: string): string | null {
  assertValidTimezone(tz);
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (isIsoDateOnly(trimmed)) {
    return resolveHouseholdMorningIso(trimmed, tz, 'nextActionAt');
  }
  const parsed = DateTime.fromISO(trimmed, { setZone: true });
  if (!parsed.isValid) {
    throw new Error(`Invalid nextActionAt ISO date/time: ${raw}`);
  }
  const utcIso = parsed.toUTC().toISO();
  if (!utcIso) {
    throw new Error(`Unable to serialize nextActionAt in UTC: ${raw}`);
  }
  return utcIso;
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
 * A card is deferred while its active defer instant is set and strictly after `now`.
 * An elapsed or exact wake-up instant is not deferred.
 */
export function isCardDeferred(
  card: Pick<Card, 'deferUntil'> & {
    nextActionAt?: string | null;
    nextActionReason?: NextActionReason | null;
  },
  now: Date,
): boolean {
  const effectiveDeferUntil =
    card.nextActionReason === 'deferred'
      ? (card.nextActionAt ?? card.deferUntil)
      : card.nextActionReason !== undefined && card.nextActionReason !== null
        ? null
        : card.deferUntil;

  if (effectiveDeferUntil === null) {
    return false;
  }

  const fastMs = parseIsoInstantMs(effectiveDeferUntil);
  if (fastMs !== null) {
    return fastMs > now.getTime();
  }

  const deferredUntil = DateTime.fromISO(effectiveDeferUntil, { setZone: true });
  if (!deferredUntil.isValid) {
    throw new Error(`Invalid deferUntil ISO date/time: ${effectiveDeferUntil}`);
  }

  return deferredUntil.toMillis() > now.getTime();
}
