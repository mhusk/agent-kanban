import type { Recurrence, RecurrenceUnit } from '../schemas/card.js';

export type MonthlyWeekdayOrdinal = 1 | 2 | 3 | 4 | -1;

export const WEEKDAY_OPTIONS: ReadonlyArray<{
  value: number;
  shortLabel: string;
  fullLabel: string;
}> = [
  { value: 0, shortLabel: 'Sun', fullLabel: 'Sunday' },
  { value: 1, shortLabel: 'Mon', fullLabel: 'Monday' },
  { value: 2, shortLabel: 'Tue', fullLabel: 'Tuesday' },
  { value: 3, shortLabel: 'Wed', fullLabel: 'Wednesday' },
  { value: 4, shortLabel: 'Thu', fullLabel: 'Thursday' },
  { value: 5, shortLabel: 'Fri', fullLabel: 'Friday' },
  { value: 6, shortLabel: 'Sat', fullLabel: 'Saturday' },
];

export const MONTHLY_WEEKDAY_ORDINALS: ReadonlyArray<{
  value: MonthlyWeekdayOrdinal;
  key: 'first' | 'second' | 'third' | 'fourth' | 'last';
  label: string;
  sentenceLabel: string;
}> = [
  { value: 1, key: 'first', label: '1st', sentenceLabel: '1st' },
  { value: 2, key: 'second', label: '2nd', sentenceLabel: '2nd' },
  { value: 3, key: 'third', label: '3rd', sentenceLabel: '3rd' },
  { value: 4, key: 'fourth', label: '4th', sentenceLabel: '4th' },
  { value: -1, key: 'last', label: 'Last', sentenceLabel: 'Last' },
];

export interface ParsedStandardCron {
  mode: 'daily' | 'weekly' | 'monthly';
  hour: number;
  minute: number;
  weekdays: number[];
  dayOfMonth: number;
}

const WEEKDAY_NAME_MAP: Readonly<Record<string, number>> = {
  sun: 0,
  sunday: 0,
  mon: 1,
  monday: 1,
  tue: 2,
  tuesday: 2,
  wed: 3,
  wednesday: 3,
  thu: 4,
  thursday: 4,
  fri: 5,
  friday: 5,
  sat: 6,
  saturday: 6,
};

const ORDINAL_NAME_MAP: Readonly<Record<string, MonthlyWeekdayOrdinal>> = {
  first: 1,
  '1st': 1,
  second: 2,
  '2nd': 2,
  third: 3,
  '3rd': 3,
  fourth: 4,
  '4th': 4,
  last: -1,
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatClockTime(hour: number, minute: number): string {
  const period = hour >= 12 ? 'PM' : 'AM';
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12}:${pad2(minute)} ${period}`;
}

function formatOrdinal(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) {
    return `${day}th`;
  }
  switch (day % 10) {
    case 1:
      return `${day}st`;
    case 2:
      return `${day}nd`;
    case 3:
      return `${day}rd`;
    default:
      return `${day}th`;
  }
}

export function parseStandardCron(expression: string): ParsedStandardCron | null {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return null;
  }
  const [minStr, hourStr, domStr, monthStr, dowStr] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (!/^\d{1,2}$/.test(minStr) || !/^\d{1,2}$/.test(hourStr) || monthStr !== '*') {
    return null;
  }
  const minute = Number(minStr);
  const hour = Number(hourStr);
  if (minute < 0 || minute > 59 || hour < 0 || hour > 23) {
    return null;
  }

  if (domStr === '*' && dowStr === '*') {
    return { mode: 'daily', hour, minute, weekdays: [6], dayOfMonth: 1 };
  }

  if (domStr === '*' && /^[0-7](?:,[0-7])*$/.test(dowStr)) {
    const normalized = Array.from(
      new Set(
        dowStr
          .split(',')
          .map((d) => Number(d) % 7)
          .filter((d) => d >= 0 && d <= 6),
      ),
    ).sort((a, b) => a - b);
    if (normalized.length > 0) {
      return { mode: 'weekly', hour, minute, weekdays: normalized, dayOfMonth: 1 };
    }
  }

  if (dowStr === '*' && /^\d{1,2}$/.test(domStr)) {
    const dayOfMonth = Number(domStr);
    if (dayOfMonth >= 1 && dayOfMonth <= 31) {
      return { mode: 'monthly', hour, minute, weekdays: [6], dayOfMonth };
    }
  }

  return null;
}

export function describeRecurrence(recurrence: Recurrence | null): string {
  if (recurrence === null) {
    return 'Does not repeat';
  }

  if (recurrence.type === 'interval_after_completion') {
    const unitLabel = recurrence.every === 1 ? recurrence.unit.replace(/s$/, '') : recurrence.unit;
    return `Every ${recurrence.every} ${unitLabel} after completion`;
  }

  if (recurrence.type === 'monthly_nth_weekday') {
    const ordinal = MONTHLY_WEEKDAY_ORDINALS.find((entry) => entry.value === recurrence.nth);
    const ordinalLabel = ordinal?.sentenceLabel ?? formatOrdinal(recurrence.nth);
    const weekdayLabel = WEEKDAY_OPTIONS[recurrence.weekday]?.fullLabel ?? 'day';
    const clock = formatClockTime(recurrence.hour, recurrence.minute);
    return `${ordinalLabel} ${weekdayLabel} of each month at ${clock}`;
  }

  const parsed = parseStandardCron(recurrence.expression);
  if (!parsed) {
    return `Custom schedule (${recurrence.expression})`;
  }

  const clock = formatClockTime(parsed.hour, parsed.minute);
  if (parsed.mode === 'daily') {
    return `Every day at ${clock}`;
  }
  if (parsed.mode === 'weekly') {
    if (parsed.weekdays.length === 7) {
      return `Every day at ${clock}`;
    }
    if (parsed.weekdays.length === 1) {
      const full = WEEKDAY_OPTIONS[parsed.weekdays[0]!]?.fullLabel ?? 'week';
      return `Every ${full} at ${clock}`;
    }
    const shortList = parsed.weekdays
      .map((day) => WEEKDAY_OPTIONS[day]?.shortLabel ?? String(day))
      .join(', ');
    return `Every ${shortList} at ${clock}`;
  }

  return `Monthly on the ${formatOrdinal(parsed.dayOfMonth)} at ${clock}`;
}

export function parseWeekdayInput(value: number | string): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 0 && value <= 6 ? value : null;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized in WEEKDAY_NAME_MAP) {
    return WEEKDAY_NAME_MAP[normalized]!;
  }
  return null;
}

export function parseMonthlyOrdinalInput(value: number | string): MonthlyWeekdayOrdinal | null {
  if (typeof value === 'number') {
    return value === 1 || value === 2 || value === 3 || value === 4 || value === -1 ? value : null;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized in ORDINAL_NAME_MAP) {
    return ORDINAL_NAME_MAP[normalized]!;
  }
  return null;
}

export function parseClockTimeString(value: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) {
    return null;
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function parseNthWeekdayPresetName(
  preset: string,
): { nth: MonthlyWeekdayOrdinal; weekday: number } | null {
  const match = /^(first|second|third|fourth|last)_([a-z]+)_monthly$/.exec(
    preset.trim().toLowerCase(),
  );
  if (!match) {
    return null;
  }
  const nth = parseMonthlyOrdinalInput(match[1]!);
  const weekday = parseWeekdayInput(match[2]!);
  if (nth === null || weekday === null) {
    return null;
  }
  return { nth, weekday };
}

function normalizeUnitName(rawUnit: string): RecurrenceUnit | null {
  const lower = rawUnit.toLowerCase();
  if (lower === 'day' || lower === 'days') {
    return 'days';
  }
  if (lower === 'week' || lower === 'weeks') {
    return 'weeks';
  }
  if (lower === 'month' || lower === 'months') {
    return 'months';
  }
  return null;
}

export function parsePresetString(raw: string): Recurrence | null {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  if (normalized === 'daily') {
    return { type: 'cron', expression: '0 9 * * *' };
  }

  const nthWeekday = parseNthWeekdayPresetName(normalized);
  if (nthWeekday) {
    return {
      type: 'monthly_nth_weekday',
      nth: nthWeekday.nth,
      weekday: nthWeekday.weekday,
      hour: 9,
      minute: 0,
    };
  }

  const weeklyMatch = /^(?:every|weekly)_([a-z]+)$/.exec(normalized);
  if (weeklyMatch) {
    const weekday = parseWeekdayInput(weeklyMatch[1]!);
    if (weekday !== null) {
      return { type: 'cron', expression: `0 9 * * ${weekday}` };
    }
  }

  const monthlyDayMatch = /^monthly_on_(?:day_)?(\d{1,2})$/.exec(normalized);
  if (monthlyDayMatch) {
    const day = Number(monthlyDayMatch[1]);
    if (day >= 1 && day <= 31) {
      return { type: 'cron', expression: `0 9 ${day} * *` };
    }
    return null;
  }

  const intervalMatch = /^every_(\d+)_(day|days|week|weeks|month|months)_after_completion$/.exec(
    normalized,
  );
  if (intervalMatch) {
    const every = Number(intervalMatch[1]);
    const unit = normalizeUnitName(intervalMatch[2]!);
    if (Number.isInteger(every) && every >= 1 && every <= 3650 && unit !== null) {
      return { type: 'interval_after_completion', every, unit };
    }
    return null;
  }

  return null;
}
