import {
  isCardDeferred,
  isIsoDateOnly,
  type Card,
  type NextActionReason,
  type Recurrence,
} from '@agent-kanban/shared';
import { describeRecurrence } from './recurrenceUi.js';

export type ScheduleBucketId = 'now' | 'next7' | 'next30' | 'later';

export const SCHEDULE_BUCKETS: ReadonlyArray<{ id: ScheduleBucketId; title: string }> = [
  { id: 'now', title: 'Due / Active Now' },
  { id: 'next7', title: 'Next 7 Days' },
  { id: 'next30', title: 'Next 30 Days' },
  { id: 'later', title: 'Later' },
];

const DATE_ONLY_UTC_MIDNIGHT = /T00:00:00\.000Z$/;
const MS_PER_DAY = 86_400_000;
const MAX_TIMEZONE_CACHE_SIZE = 128;

const validatedTimeZones = new Map<string, string>();
const calendarDayFormatters = new Map<string, Intl.DateTimeFormat>();
const shortWeekdayFormatters = new Map<string, Intl.DateTimeFormat>();
const zonedDateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
let utcDateOnlyFormatter: Intl.DateTimeFormat | null = null;

function getCalendarDayFormatter(zone: string): Intl.DateTimeFormat {
  let formatter = calendarDayFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    calendarDayFormatters.set(zone, formatter);
  }
  return formatter;
}

function getShortWeekdayFormatter(zone: string): Intl.DateTimeFormat {
  let formatter = shortWeekdayFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      weekday: 'short',
    });
    shortWeekdayFormatters.set(zone, formatter);
  }
  return formatter;
}

function getUtcDateOnlyFormatter(): Intl.DateTimeFormat {
  if (!utcDateOnlyFormatter) {
    utcDateOnlyFormatter = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      timeZone: 'UTC',
    });
  }
  return utcDateOnlyFormatter;
}

function getZonedDateTimeFormatter(zone: string): Intl.DateTimeFormat {
  let formatter = zonedDateTimeFormatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: zone,
    });
    zonedDateTimeFormatters.set(zone, formatter);
  }
  return formatter;
}

export interface ScheduleCardRef {
  card: Card;
  nextOccurrences: string[];
  cadence: string;
  effectiveLeadDays: number;
}

export interface UpcomingTimelineItem {
  key: string;
  card: Card;
  bucket: ScheduleBucketId;
  kind: 'active' | 'snoozed' | 'occurrence' | 'follow_up' | 'check_back';
  whenIso: string | null;
  dateOnly: boolean;
  wakesLabel: string | null;
  snoozedLabel: string | null;
  cadence: string | null;
  sortOffset: number;
}

export interface SnoozePreset {
  id: 'tomorrow' | 'monday' | 'week';
  label: string;
  deferUntil: string;
}

export interface FollowUpPreset {
  id: 'tomorrow' | 'monday' | 'three' | 'week';
  label: string;
  followUpAt: string;
}

export interface NextActionPreset {
  id: 'tomorrow' | 'two' | 'three' | 'monday' | 'week';
  label: string;
  nextActionAt: string;
}

export const NEXT_ACTION_REASON_LABELS: Record<NextActionReason, string> = {
  deferred: 'Deferred (Snooze)',
  waiting_on_person: 'Waiting on person',
  not_yet_actionable: 'Not yet actionable',
  follow_up: 'Follow up (blocked)',
};

export function isDateOnlyInstant(iso: string): boolean {
  return isIsoDateOnly(iso) || DATE_ONLY_UTC_MIDNIGHT.test(iso);
}

export function calendarDayKey(iso: string, timeZone: string, dateOnly: boolean): string {
  if (dateOnly) {
    return iso.slice(0, 10);
  }

  const instant = new Date(iso);
  const zone = safeTimeZone(timeZone);
  const parts = getCalendarDayFormatter(zone).formatToParts(instant);
  const year = parts.find((part) => part.type === 'year')?.value ?? '0000';
  const month = parts.find((part) => part.type === 'month')?.value ?? '01';
  const day = parts.find((part) => part.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

export function calendarDayOffset(targetKey: string, todayKey: string): number {
  const [targetYear, targetMonth, targetDay] = targetKey.split('-').map(Number);
  const [todayYear, todayMonth, todayDay] = todayKey.split('-').map(Number);
  const targetUtc = Date.UTC(targetYear!, targetMonth! - 1, targetDay!);
  const todayUtc = Date.UTC(todayYear!, todayMonth! - 1, todayDay!);
  return Math.round((targetUtc - todayUtc) / MS_PER_DAY);
}

export function bucketForDayOffset(offset: number): ScheduleBucketId {
  if (offset <= 0) {
    return 'now';
  }
  if (offset <= 7) {
    return 'next7';
  }
  if (offset <= 30) {
    return 'next30';
  }
  return 'later';
}

function formatSnoozeChipsForOffset(
  deferUntil: string,
  zone: string,
  offset: number,
): { wakesLabel: string; snoozedLabel: string } {
  const wakesLabel =
    offset <= 0 ? 'Wakes today' : offset === 1 ? 'Wakes in 1d' : `Wakes in ${offset}d`;
  const weekday = getShortWeekdayFormatter(zone).format(new Date(deferUntil));
  const snoozedLabel = offset <= 0 ? 'Snoozed until today' : `Snoozed until ${weekday}`;
  return { wakesLabel, snoozedLabel };
}

export function formatSnoozeChips(
  deferUntil: string,
  timeZone: string,
  now: Date,
): { wakesLabel: string; snoozedLabel: string } {
  const zone = safeTimeZone(timeZone);
  const todayKey = calendarDayKey(now.toISOString(), zone, false);
  const wakeKey = calendarDayKey(deferUntil, zone, false);
  const offset = calendarDayOffset(wakeKey, todayKey);
  return formatSnoozeChipsForOffset(deferUntil, zone, offset);
}

/** Zoned clock time for the same instant `formatSnoozeChips` summarizes. */
export function formatSnoozeUntil(deferUntil: string, timeZone: string): string {
  return formatZonedDateTime(deferUntil, timeZone);
}

export function formatScheduleInstant(
  iso: string | null,
  timeZone: string,
  dateOnly = false,
): string {
  if (iso === null) {
    return 'No due date';
  }
  if (dateOnly || isDateOnlyInstant(iso)) {
    const [year, month, day] = iso.slice(0, 10).split('-').map(Number);
    return getUtcDateOnlyFormatter().format(new Date(Date.UTC(year!, month! - 1, day!)));
  }
  return formatZonedDateTime(iso, timeZone);
}

function formatZonedDateTime(iso: string, timeZone: string): string {
  return getZonedDateTimeFormatter(safeTimeZone(timeZone)).format(new Date(iso));
}

export function formatLastCompletedSummary(iso: string | null, timeZone: string): string {
  if (iso === null) {
    return 'Not completed yet';
  }
  return `Last completed ${formatScheduleInstant(iso, timeZone, false)}`;
}

export function formatLeadDaysSummary(
  effectiveLeadDays: number,
  autoDefer: boolean | undefined,
): string {
  if (autoDefer === false) {
    return 'Stays visible until you snooze it';
  }
  if (effectiveLeadDays <= 0) {
    return 'Wakes on the due date';
  }
  if (effectiveLeadDays === 1) {
    return 'Wakes 1 day before due';
  }
  return `Wakes ${effectiveLeadDays} days before due`;
}

export function countSnoozedCards(
  input: { recurring: ReadonlyArray<{ card: Card }>; deferredCards: readonly Card[] },
  now: Date = new Date(),
): number {
  let count = 0;
  for (const entry of input.recurring) {
    if (isCardDeferred(entry.card, now)) {
      count += 1;
    }
  }
  for (const card of input.deferredCards) {
    if (isCardDeferred(card, now)) {
      count += 1;
    }
  }
  return count;
}

export function buildUpcomingTimeline(
  input: {
    timezone: string;
    recurring: readonly ScheduleCardRef[];
    deferredCards: readonly Card[];
    followUpCards?: readonly Card[];
    checkBackCards?: readonly Card[];
  },
  now: Date = new Date(),
): UpcomingTimelineItem[] {
  const zone = safeTimeZone(input.timezone.trim().length > 0 ? input.timezone : 'UTC');
  const todayKey = calendarDayKey(now.toISOString(), zone, false);
  const items: UpcomingTimelineItem[] = [];

  for (const entry of input.recurring) {
    const deferIso =
      entry.card.nextActionReason === 'deferred'
        ? entry.card.nextActionAt
        : entry.card.nextActionReason === null
          ? entry.card.deferUntil
          : null;
    const deferred = isCardDeferred(entry.card, now) && deferIso !== null;
    if (deferred && deferIso !== null) {
      items.push(snoozedItem(entry.card, deferIso, entry.cadence, zone, todayKey));
    } else {
      items.push(activeItem(entry, zone, todayKey));
    }

    const represented = new Set<string>();
    if (!deferred && entry.card.due !== null) {
      represented.add(entry.card.due);
    }
    entry.nextOccurrences.forEach((occurrence, index) => {
      if (represented.has(occurrence)) {
        return;
      }
      const dateOnly = isDateOnlyInstant(occurrence);
      const offset = dayOffsetFromToday(occurrence, zone, todayKey, dateOnly);
      if (offset < 0) {
        return;
      }
      items.push({
        key: `${entry.card.id}:occ:${index}:${occurrence}`,
        card: entry.card,
        bucket: bucketForDayOffset(offset),
        kind: 'occurrence',
        whenIso: occurrence,
        dateOnly,
        wakesLabel: null,
        snoozedLabel: null,
        cadence: entry.cadence,
        sortOffset: offset,
      });
    });
  }

  for (const card of input.deferredCards) {
    const deferIso = card.nextActionReason === 'deferred' ? card.nextActionAt : card.deferUntil;
    if (deferIso === null || !isCardDeferred(card, now)) {
      continue;
    }
    items.push(snoozedItem(card, deferIso, null, zone, todayKey));
  }

  for (const card of input.followUpCards ?? []) {
    const followIso = card.nextActionReason === 'follow_up' ? card.nextActionAt : card.followUpAt;
    if (followIso === null) {
      continue;
    }
    items.push(followUpItem(card, followIso, zone, todayKey));
  }

  for (const card of input.checkBackCards ?? []) {
    const checkIso =
      card.nextActionReason === 'waiting_on_person' ? card.nextActionAt : card.checkBackAt;
    if (checkIso === null) {
      continue;
    }
    items.push(checkBackItem(card, checkIso, zone, todayKey));
  }

  items.sort((a, b) => {
    if (a.sortOffset !== b.sortOffset) {
      return a.sortOffset - b.sortOffset;
    }
    const titleDiff = a.card.title.localeCompare(b.card.title);
    if (titleDiff !== 0) {
      return titleDiff;
    }
    return a.key.localeCompare(b.key);
  });
  return items;
}

export function groupUpcomingTimeline(
  items: readonly UpcomingTimelineItem[],
): Array<{ id: ScheduleBucketId; title: string; items: UpcomingTimelineItem[] }> {
  return SCHEDULE_BUCKETS.map((bucket) => ({
    id: bucket.id,
    title: bucket.title,
    items: items.filter((item) => item.bucket === bucket.id),
  })).filter((bucket) => bucket.items.length > 0);
}

export function buildSnoozePresets(now: Date = new Date()): SnoozePreset[] {
  return [
    { id: 'tomorrow', label: 'Tomorrow 9 AM', deferUntil: localMorning(now, 1) },
    { id: 'monday', label: 'Next Monday', deferUntil: nextMondayMorning(now) },
    { id: 'week', label: '+7 days', deferUntil: localMorning(now, 7) },
  ];
}

export function buildFollowUpPresets(now: Date = new Date()): FollowUpPreset[] {
  return [
    { id: 'tomorrow', label: 'Tomorrow 9 AM', followUpAt: localMorning(now, 1) },
    { id: 'monday', label: 'Next Monday', followUpAt: nextMondayMorning(now) },
    { id: 'three', label: '+3 days', followUpAt: localMorning(now, 3) },
    { id: 'week', label: '+7 days', followUpAt: localMorning(now, 7) },
  ];
}

export function buildNextActionPresets(now: Date = new Date()): NextActionPreset[] {
  return [
    { id: 'tomorrow', label: 'Tomorrow 9 AM', nextActionAt: localMorning(now, 1) },
    { id: 'two', label: '+2 days', nextActionAt: localMorning(now, 2) },
    { id: 'three', label: '+3 days', nextActionAt: localMorning(now, 3) },
    { id: 'monday', label: 'Next Monday', nextActionAt: nextMondayMorning(now) },
    { id: 'week', label: '+7 days', nextActionAt: localMorning(now, 7) },
  ];
}

function formatFollowUpLabelForOffset(followUpAt: string, zone: string, offset: number): string {
  if (offset <= 0) {
    return 'Follow up today';
  }
  if (offset === 1) {
    return 'Follow up tomorrow';
  }
  const weekday = getShortWeekdayFormatter(zone).format(new Date(followUpAt));
  return `Follow up ${weekday}`;
}

export function formatFollowUpLabel(followUpAt: string, timeZone: string, now: Date): string {
  const zone = safeTimeZone(timeZone);
  const offset = dayOffset(followUpAt, zone, now, false);
  return formatFollowUpLabelForOffset(followUpAt, zone, offset);
}

function formatCheckBackLabelForOffset(checkBackAt: string, zone: string, offset: number): string {
  if (offset <= 0) {
    return 'Check back today';
  }
  if (offset === 1) {
    return 'Check back tomorrow';
  }
  const weekday = getShortWeekdayFormatter(zone).format(new Date(checkBackAt));
  return `Check back ${weekday}`;
}

export function formatCheckBackLabel(checkBackAt: string, timeZone: string, now: Date): string {
  const zone = safeTimeZone(timeZone);
  const offset = dayOffset(checkBackAt, zone, now, false);
  return formatCheckBackLabelForOffset(checkBackAt, zone, offset);
}

export function formatNextActionLabel(
  nextActionAt: string,
  reason: NextActionReason | null,
  timeZone: string,
  now: Date,
): string {
  switch (reason) {
    case 'waiting_on_person':
      return formatCheckBackLabel(nextActionAt, timeZone, now);
    case 'follow_up':
      return formatFollowUpLabel(nextActionAt, timeZone, now);
    case 'not_yet_actionable':
      return `Actionable ${formatScheduleInstant(nextActionAt, timeZone, false)}`;
    case 'deferred':
    case null:
    default:
      return formatSnoozeChips(nextActionAt, timeZone, now).snoozedLabel;
  }
}

function safeTimeZone(timeZone: string): string {
  const cached = validatedTimeZones.get(timeZone);
  if (cached !== undefined) {
    return cached;
  }
  let resolved = 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    resolved = timeZone;
  } catch {
    resolved = 'UTC';
  }
  if (validatedTimeZones.size < MAX_TIMEZONE_CACHE_SIZE) {
    validatedTimeZones.set(timeZone, resolved);
  }
  return resolved;
}

function dayOffsetFromToday(
  iso: string,
  zone: string,
  todayKey: string,
  dateOnly: boolean,
): number {
  const targetKey = calendarDayKey(iso, zone, dateOnly);
  return calendarDayOffset(targetKey, todayKey);
}

function dayOffset(iso: string, timeZone: string, now: Date, dateOnly: boolean): number {
  const todayKey = calendarDayKey(now.toISOString(), timeZone, false);
  return dayOffsetFromToday(iso, timeZone, todayKey, dateOnly);
}

function followUpItem(
  card: Card,
  followUpAt: string,
  zone: string,
  todayKey: string,
): UpcomingTimelineItem {
  const offset = dayOffsetFromToday(followUpAt, zone, todayKey, false);
  return {
    key: `${card.id}:follow-up`,
    card,
    bucket: bucketForDayOffset(offset),
    kind: 'follow_up',
    whenIso: followUpAt,
    dateOnly: false,
    wakesLabel: formatFollowUpLabelForOffset(followUpAt, zone, offset),
    snoozedLabel: null,
    cadence: null,
    sortOffset: offset,
  };
}

function checkBackItem(
  card: Card,
  checkBackAt: string,
  zone: string,
  todayKey: string,
): UpcomingTimelineItem {
  const offset = dayOffsetFromToday(checkBackAt, zone, todayKey, false);
  return {
    key: `${card.id}:check-back`,
    card,
    bucket: bucketForDayOffset(offset),
    kind: 'check_back',
    whenIso: checkBackAt,
    dateOnly: false,
    wakesLabel: formatCheckBackLabelForOffset(checkBackAt, zone, offset),
    snoozedLabel: null,
    cadence: null,
    sortOffset: offset,
  };
}

function snoozedItem(
  card: Card,
  deferUntil: string,
  cadence: string | null,
  zone: string,
  todayKey: string,
): UpcomingTimelineItem {
  const offset = dayOffsetFromToday(deferUntil, zone, todayKey, false);
  const chips = formatSnoozeChipsForOffset(deferUntil, zone, offset);
  return {
    key: `${card.id}:snoozed`,
    card,
    bucket: bucketForDayOffset(offset),
    kind: 'snoozed',
    whenIso: deferUntil,
    dateOnly: false,
    wakesLabel: chips.wakesLabel,
    snoozedLabel: chips.snoozedLabel,
    cadence,
    sortOffset: offset,
  };
}

function activeItem(entry: ScheduleCardRef, zone: string, todayKey: string): UpcomingTimelineItem {
  const whenIso = entry.card.due;
  if (whenIso === null) {
    return {
      key: `${entry.card.id}:active`,
      card: entry.card,
      bucket: 'now',
      kind: 'active',
      whenIso: null,
      dateOnly: false,
      wakesLabel: null,
      snoozedLabel: null,
      cadence: entry.cadence,
      sortOffset: 0,
    };
  }
  const dateOnly = isDateOnlyInstant(whenIso);
  const offset = dayOffsetFromToday(whenIso, zone, todayKey, dateOnly);
  return {
    key: `${entry.card.id}:active`,
    card: entry.card,
    bucket: bucketForDayOffset(offset),
    kind: 'active',
    whenIso,
    dateOnly,
    wakesLabel: null,
    snoozedLabel: null,
    cadence: entry.cadence,
    sortOffset: offset,
  };
}

/** Human-readable cadence for the Schedule tab. Null when the card does not repeat. */
export function formatScheduleCadence(recurrence: Recurrence | null): string | null {
  if (recurrence === null) {
    return null;
  }
  return describeRecurrence(recurrence);
}

function localMorning(now: Date, plusDays: number): string {
  const next = new Date(now.getTime());
  next.setDate(next.getDate() + plusDays);
  next.setHours(9, 0, 0, 0);
  return next.toISOString();
}

function nextMondayMorning(now: Date): string {
  const next = new Date(now.getTime());
  const day = next.getDay();
  const delta = (8 - day) % 7 || 7;
  next.setDate(next.getDate() + delta);
  next.setHours(9, 0, 0, 0);
  return next.toISOString();
}
