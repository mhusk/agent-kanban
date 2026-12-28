import { DateTime } from 'luxon';
import type { ActivityAction } from '../schemas/activity.js';
import type {
  CompletedCardSummary,
  StaleCardSummary,
  StaleReason,
  StaleThresholds,
  WeeklyAnalyticsResponse,
  WeeklyTrendBucket,
  WipColumnSummary,
} from '../schemas/analytics.js';
import { formatWeekLabel } from '../schemas/analytics.js';
import type { CardStatus, NextActionReason, Recurrence } from '../schemas/card.js';
import { isValidIanaTimezone, normalizeTag } from '../schemas/common.js';
import { isCardDeferred, isDueSoon, isOverdue } from './dates.js';

const DAY_MS = 86_400_000;

export interface AnalyticsCardInput {
  id: string;
  title: string;
  status: CardStatus;
  tags: readonly string[];
  assignedUserIds: readonly string[];
  archived: boolean;
  recurrence: Recurrence | null;
  deferUntil: string | null;
  followUpAt: string | null;
  nextActionAt?: string | null;
  nextActionReason?: NextActionReason | null;
  due: string | null;
  dueHasTime: boolean;
  enteredStatusAt: string;
  lastTouchedAt: string;
}

export interface AnalyticsActivityInput {
  id: string;
  cardId: string;
  actorId: string;
  action: ActivityAction;
  diff: Readonly<Record<string, { from?: unknown; to?: unknown }>>;
  createdAt: string;
}

export interface MondayWeekBucket {
  weekStart: string;
  weekEnd: string;
  label: string;
  startMs: number;
  endMs: number;
}

export interface ComputeWeeklyAnalyticsInput {
  now: Date;
  timezone: string;
  weeks: number;
  weekStart?: string;
  assignedToUserId?: string | null;
  tag?: string | null;
  thresholds: StaleThresholds;
  cards: readonly AnalyticsCardInput[];
  activities: readonly AnalyticsActivityInput[];
}

interface CompletionHit {
  cardId: string;
  weekStart: string;
  at: string;
  recurring: boolean;
}

function assertTimezone(tz: string): void {
  if (!isValidIanaTimezone(tz)) {
    throw new Error(`Invalid IANA timezone: ${tz}`);
  }
}

function zonedDateTime(input: Date | string, zone: string): DateTime {
  const dt =
    input instanceof Date
      ? DateTime.fromJSDate(input, { zone })
      : DateTime.fromISO(input, { setZone: true }).setZone(zone);
  if (!dt.isValid) {
    throw new Error(`Invalid date/time input: ${String(input)}`);
  }
  return dt;
}

function mondayOf(dt: DateTime): DateTime {
  return dt.minus({ days: dt.weekday - 1 }).startOf('day');
}

function roundDays(value: number): number {
  return Math.round(value * 10) / 10;
}

function ageInDays(iso: string, now: Date): number {
  const parsed = DateTime.fromISO(iso, { setZone: true });
  if (!parsed.isValid) {
    throw new Error(`Invalid ISO date/time: ${iso}`);
  }
  return (now.getTime() - parsed.toMillis()) / DAY_MS;
}

function isOlderThan(iso: string, now: Date, days: number): boolean {
  return ageInDays(iso, now) > days;
}

function emptyColumn(): WipColumnSummary {
  return { count: 0, avgAgeDays: null, oldestAgeDays: null };
}

function columnFromAges(ages: readonly number[]): WipColumnSummary {
  if (ages.length === 0) {
    return emptyColumn();
  }
  const total = ages.reduce((sum, age) => sum + age, 0);
  return {
    count: ages.length,
    avgAgeDays: roundDays(total / ages.length),
    oldestAgeDays: roundDays(Math.max(...ages)),
  };
}

function matchesTag(card: AnalyticsCardInput, tag: string | null): boolean {
  if (tag === null) {
    return true;
  }
  return card.tags.some((value) => normalizeTag(value) === tag);
}

function matchesAssignee(card: AnalyticsCardInput, userId: string | null): boolean {
  if (userId === null) {
    return true;
  }
  return card.assignedUserIds.includes(userId);
}

function activityMatchesPerson(
  card: AnalyticsCardInput,
  activity: AnalyticsActivityInput,
  userId: string | null,
): boolean {
  if (userId === null) {
    return true;
  }
  if (card.assignedUserIds.includes(userId)) {
    return true;
  }
  return card.assignedUserIds.length === 0 && activity.actorId === userId;
}

function movedToDone(diff: AnalyticsActivityInput['diff']): boolean {
  const status = diff.status;
  if (!status) {
    return false;
  }
  return status.to === 'done' && status.from !== 'done';
}

function isCompletionActivity(activity: AnalyticsActivityInput, recurring: boolean): boolean {
  if (recurring) {
    return activity.action === 'card.completed';
  }
  if (activity.action === 'card.completed') {
    return true;
  }
  if (activity.action !== 'card.status_changed' && activity.action !== 'card.updated') {
    return false;
  }
  return movedToDone(activity.diff);
}

function staleRank(reason: StaleReason): number {
  switch (reason) {
    case 'doing_aged':
      return 0;
    case 'blocked_no_follow_up':
    case 'blocked_aged':
      return 1;
    case 'todo_untouched':
      return 2;
    default: {
      const neverReason: never = reason;
      return neverReason;
    }
  }
}

export function buildMondayWeekBuckets(now: Date, tz: string, weeks: number): MondayWeekBucket[] {
  assertTimezone(tz);
  if (!Number.isInteger(weeks) || weeks < 1 || weeks > 26) {
    throw new RangeError('weeks must be an integer from 1 to 26');
  }
  const currentMonday = mondayOf(zonedDateTime(now, tz));
  const buckets: MondayWeekBucket[] = [];
  for (let offset = weeks - 1; offset >= 0; offset -= 1) {
    const start = currentMonday.minus({ weeks: offset });
    const weekStart = start.toISODate();
    const weekEnd = start.plus({ days: 6 }).toISODate();
    if (!weekStart || !weekEnd) {
      throw new Error(`Unable to build a week bucket in timezone ${tz}`);
    }
    buckets.push({
      weekStart,
      weekEnd,
      label: formatWeekLabel(weekStart),
      startMs: start.toMillis(),
      endMs: start.plus({ weeks: 1 }).toMillis(),
    });
  }
  return buckets;
}

export function resolveAnalyticsWeekKey(isoTimestamp: string, tz: string): string {
  assertTimezone(tz);
  const monday = mondayOf(zonedDateTime(isoTimestamp, tz));
  const key = monday.toISODate();
  if (!key) {
    throw new Error(`Unable to resolve a week key in timezone ${tz}: ${isoTimestamp}`);
  }
  return key;
}

/**
 * Stale means strictly older than the threshold, measured in 24-hour periods.
 * Snoozed cards and blocked cards with a future follow-up are not stale.
 */
export function classifyStaleCard(
  card: AnalyticsCardInput,
  now: Date,
  thresholds: StaleThresholds,
): StaleReason | null {
  if (card.archived || card.status === 'done' || isCardDeferred(card, now)) {
    return null;
  }
  const hasFollowUpSchedule =
    card.followUpAt !== null ||
    (card.nextActionAt != null &&
      (card.nextActionReason === 'follow_up' || card.nextActionReason === 'waiting_on_person'));
  const followUpInstant =
    card.followUpAt ??
    (card.nextActionReason === 'follow_up' || card.nextActionReason === 'waiting_on_person'
      ? (card.nextActionAt ?? null)
      : null);

  if (
    card.status === 'blocked' &&
    followUpInstant !== null &&
    DateTime.fromISO(followUpInstant, { setZone: true }).toMillis() > now.getTime()
  ) {
    return null;
  }

  switch (card.status) {
    case 'doing':
      return isOlderThan(card.enteredStatusAt, now, thresholds.doingStaleDays)
        ? 'doing_aged'
        : null;
    case 'blocked':
      if (!hasFollowUpSchedule) {
        return isOlderThan(card.enteredStatusAt, now, thresholds.blockedNoFollowUpStaleDays)
          ? 'blocked_no_follow_up'
          : null;
      }
      return isOlderThan(card.enteredStatusAt, now, thresholds.blockedStaleDays)
        ? 'blocked_aged'
        : null;
    case 'todo':
      return isOlderThan(card.enteredStatusAt, now, thresholds.todoStaleDays) &&
        isOlderThan(card.lastTouchedAt, now, thresholds.todoStaleDays)
        ? 'todo_untouched'
        : null;
    default: {
      const neverStatus: never = card.status;
      return neverStatus;
    }
  }
}

function compareStale(left: StaleCardSummary, right: StaleCardSummary): number {
  const rank = staleRank(left.staleReason) - staleRank(right.staleReason);
  if (rank !== 0) {
    return rank;
  }
  if (left.enteredStatusAt !== right.enteredStatusAt) {
    return left.enteredStatusAt < right.enteredStatusAt ? -1 : 1;
  }
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function computeWeeklyAnalytics(
  input: ComputeWeeklyAnalyticsInput,
): WeeklyAnalyticsResponse {
  const tag = input.tag ? normalizeTag(input.tag) : null;
  if (input.tag && (tag === null || tag.length === 0)) {
    throw new Error('Invalid tag filter');
  }
  const assignedTo = input.assignedToUserId ?? null;
  const buckets = buildMondayWeekBuckets(input.now, input.timezone, input.weeks);
  const bucketByStart = new Map(buckets.map((bucket) => [bucket.weekStart, bucket]));
  const selectedWeekStart = input.weekStart ?? buckets[buckets.length - 1]?.weekStart;
  if (!selectedWeekStart || !bucketByStart.has(selectedWeekStart)) {
    throw new Error('weekStart is outside the requested window');
  }

  const cardsById = new Map(input.cards.map((card) => [card.id, card]));
  const createdByWeek = new Map<string, number>();
  const oneOffByKey = new Map<string, CompletionHit>();
  const recurringHits: CompletionHit[] = [];

  for (const activity of input.activities) {
    const card = cardsById.get(activity.cardId);
    if (!card || !matchesTag(card, tag) || !activityMatchesPerson(card, activity, assignedTo)) {
      continue;
    }
    let weekKey: string;
    try {
      weekKey = resolveAnalyticsWeekKey(activity.createdAt, input.timezone);
    } catch {
      continue;
    }
    if (!bucketByStart.has(weekKey)) {
      continue;
    }

    if (activity.action === 'card.created') {
      createdByWeek.set(weekKey, (createdByWeek.get(weekKey) ?? 0) + 1);
      continue;
    }

    const recurring = card.recurrence !== null;
    if (!isCompletionActivity(activity, recurring)) {
      continue;
    }
    const hit: CompletionHit = {
      cardId: card.id,
      weekStart: weekKey,
      at: activity.createdAt,
      recurring,
    };
    if (recurring) {
      recurringHits.push(hit);
      continue;
    }
    const dedupeKey = `${card.id}:${weekKey}`;
    const existing = oneOffByKey.get(dedupeKey);
    if (!existing || hit.at < existing.at) {
      oneOffByKey.set(dedupeKey, hit);
    }
  }

  const hits = [...oneOffByKey.values(), ...recurringHits];
  const trend: WeeklyTrendBucket[] = buckets.map((bucket) => {
    const weekHits = hits.filter((hit) => hit.weekStart === bucket.weekStart);
    const oneOffCompleted = weekHits.filter((hit) => !hit.recurring).length;
    const recurringCompleted = weekHits.filter((hit) => hit.recurring).length;
    const totalCompleted = oneOffCompleted + recurringCompleted;
    const created = createdByWeek.get(bucket.weekStart) ?? 0;
    return {
      weekStart: bucket.weekStart,
      weekEnd: bucket.weekEnd,
      label: bucket.label,
      created,
      oneOffCompleted,
      recurringCompleted,
      totalCompleted,
      netDelta: created - totalCompleted,
    };
  });

  const openCards = input.cards.filter(
    (card) => !card.archived && matchesTag(card, tag) && matchesAssignee(card, assignedTo),
  );
  const activeCards = openCards.filter(
    (card) => card.status !== 'done' && !isCardDeferred(card, input.now),
  );
  const agesFor = (status: CardStatus): number[] =>
    activeCards
      .filter((card) => card.status === status)
      .map((card) => ageInDays(card.enteredStatusAt, input.now));

  const completedByCard = new Map<string, CompletionHit[]>();
  for (const hit of hits) {
    if (hit.weekStart !== selectedWeekStart) {
      continue;
    }
    const group = completedByCard.get(hit.cardId) ?? [];
    group.push(hit);
    completedByCard.set(hit.cardId, group);
  }

  const completedCards: CompletedCardSummary[] = [];
  for (const [cardId, group] of completedByCard) {
    const card = cardsById.get(cardId);
    if (!card) {
      continue;
    }
    const latest = group.reduce((best, hit) => (hit.at > best.at ? hit : best), group[0]!);
    completedCards.push({
      id: card.id,
      title: card.title,
      status: card.status,
      recurring: card.recurrence !== null,
      occurrenceCount: group.length,
      completedAt: latest.at,
      tags: [...card.tags],
      assignedUserIds: [...card.assignedUserIds],
    });
  }
  completedCards.sort((left, right) => {
    if (left.completedAt !== right.completedAt) {
      return left.completedAt < right.completedAt ? 1 : -1;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });

  const staleCards: StaleCardSummary[] = [];
  for (const card of openCards) {
    const reason = classifyStaleCard(card, input.now, input.thresholds);
    if (!reason) {
      continue;
    }
    staleCards.push({
      id: card.id,
      title: card.title,
      status: card.status,
      staleReason: reason,
      enteredStatusAt: card.enteredStatusAt,
      lastTouchedAt: card.lastTouchedAt,
      ageDays: roundDays(ageInDays(card.enteredStatusAt, input.now)),
      tags: [...card.tags],
      assignedUserIds: [...card.assignedUserIds],
    });
  }
  staleCards.sort(compareStale);

  const generatedAt = input.now.toISOString();
  return {
    timezone: input.timezone,
    generatedAt,
    weeks: input.weeks,
    selectedWeekStart,
    thresholds: input.thresholds,
    filters: { assignedTo, tag },
    trend,
    wip: {
      todo: columnFromAges(agesFor('todo')),
      doing: columnFromAges(agesFor('doing')),
      blocked: columnFromAges(agesFor('blocked')),
      snoozed: openCards.filter((card) => card.status !== 'done' && isCardDeferred(card, input.now))
        .length,
      overdue: openCards.filter((card) =>
        isOverdue(
          {
            due: card.due,
            dueHasTime: card.dueHasTime,
            status: card.status,
            archived: card.archived,
          },
          input.now,
          input.timezone,
        ),
      ).length,
      dueSoon: openCards.filter((card) =>
        isDueSoon(
          {
            due: card.due,
            dueHasTime: card.dueHasTime,
            status: card.status,
            archived: card.archived,
          },
          input.now,
          input.timezone,
        ),
      ).length,
    },
    staleCards,
    completedCards,
  };
}
