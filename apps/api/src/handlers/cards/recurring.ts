import { z } from 'zod';
import {
  describeRecurrence,
  isCardDeferred,
  type Card,
  type PublicCard,
  type Recurrence,
} from '@agent-kanban/shared';
import { projectNextOccurrences, resolveDefaultLeadDays } from '@agent-kanban/shared/server';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import {
  WORST_CASE_PAGE_CURSOR,
  fitToByteBudget,
  jsonUtf8Bytes,
  maxItemBytes,
  responseEnvelopeOverhead,
  takeByteLimitedPage,
  type PageCapReason,
} from '../../lib/responseBudget.js';
import { parseStoredCard, visibleCardsQuery } from '../../lib/visibility.js';
import { visibleEntityIds } from '../../services/noteLinks.js';
import type { AuthContext } from '../../types/express.js';
import type { ListRecurringCardsDeps } from './deps.js';
import { decodeCardPageCursor, encodeCardPageCursor } from './pagination.js';
import { toPublicCard } from './presenters.js';
import type { CardReadClock } from './sorting.js';

export const LIST_RECURRING_MAX_LIMIT = 50;

const ListRecurringCardsQuerySchema = z.object({
  horizonDays: z.coerce.number().int().min(1).max(366).optional().default(60),
  limit: z.coerce.number().int().min(1).max(LIST_RECURRING_MAX_LIMIT).optional(),
  cursor: z.string().trim().min(1).optional(),
});

const MAX_SCHEDULE_OCCURRENCES = 400;
const MS_PER_DAY = 86_400_000;

function describeRecurrenceCadence(recurrence: Recurrence): string {
  switch (recurrence.type) {
    case 'interval_after_completion': {
      if (recurrence.every === 1) {
        switch (recurrence.unit) {
          case 'days':
            return 'every day';
          case 'weeks':
            return 'every week';
          case 'months':
            return 'every month';
          default: {
            const unsupported: never = recurrence.unit;
            return `every ${String(unsupported)}`;
          }
        }
      }
      return `every ${recurrence.every} ${recurrence.unit}`;
    }
    case 'cron':
      return recurrence.expression;
    case 'monthly_nth_weekday':
      return describeRecurrence(recurrence);
    default: {
      const unsupported: never = recurrence;
      throw new Error(`Unsupported recurrence type: ${String(unsupported)}`);
    }
  }
}

function effectiveLeadDaysForRecurrence(
  recurrence: Recurrence,
  nextDueIso: string | null,
  completedAt: string | null,
  now: Date,
  defaultTz: string,
  dueHasTime: boolean,
): number {
  if (typeof recurrence.leadDays === 'number') {
    return recurrence.leadDays;
  }
  if (nextDueIso === null) {
    return 0;
  }
  return resolveDefaultLeadDays(recurrence, nextDueIso, completedAt ?? now, defaultTz, {
    dueHasTime,
  });
}

function projectNextOccurrence(
  recurrence: Recurrence,
  from: Date | string,
  currentDue: string | null,
  defaultTz: string,
  dueHasTime: boolean,
): string {
  try {
    const projected = projectNextOccurrences(recurrence, from, currentDue, 1, defaultTz, {
      dueHasTime,
    });
    const next = projected[0];
    if (!next) {
      throw new Error('Recurrence projection returned no occurrence');
    }
    return next;
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    throw new AppError(
      400,
      'INVALID_RECURRENCE',
      error instanceof Error ? error.message : 'Invalid card recurrence rule',
    );
  }
}

function projectOccurrencesWithinHorizon(
  recurrence: Recurrence,
  from: Date,
  currentDue: string | null,
  horizonDays: number,
  defaultTz: string,
  dueHasTime: boolean,
): string[] {
  const horizonEndMs = from.getTime() + horizonDays * MS_PER_DAY;

  switch (recurrence.type) {
    case 'interval_after_completion': {
      const next = projectNextOccurrence(recurrence, from, currentDue, defaultTz, dueHasTime);
      return Date.parse(next) <= horizonEndMs ? [next] : [];
    }
    case 'cron':
    case 'monthly_nth_weekday': {
      const occurrences: string[] = [];
      let cursorFrom: Date | string = from;
      let cursorDue = currentDue;
      for (let index = 0; index < MAX_SCHEDULE_OCCURRENCES; index += 1) {
        const next = projectNextOccurrence(
          recurrence,
          cursorFrom,
          cursorDue,
          defaultTz,
          dueHasTime,
        );
        const nextMs = Date.parse(next);
        if (nextMs > horizonEndMs) {
          break;
        }
        if (cursorDue !== null && nextMs <= Date.parse(cursorDue)) {
          break;
        }
        occurrences.push(next);
        cursorFrom = next;
        cursorDue = next;
      }
      return occurrences;
    }
    default: {
      const unsupported: never = recurrence;
      throw new AppError(
        400,
        'INVALID_RECURRENCE',
        `Unsupported recurrence type: ${String(unsupported)}`,
      );
    }
  }
}

function earliestScheduleInstantMs(entry: RecurringScheduleEntry): number {
  const candidates = [entry.card.due, entry.nextOccurrences[0] ?? null]
    .filter((value): value is string => value !== null)
    .map((value) => Date.parse(value))
    .filter((value) => Number.isFinite(value));
  if (candidates.length === 0) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.min(...candidates);
}

export interface RecurringScheduleEntry {
  card: PublicCard;
  nextOccurrences: string[];
  cadence: string;
  cadenceLabel: string;
  effectiveLeadDays: number;
}

type ScheduleEntry = RecurringScheduleEntry & { textTrimmed?: true };
type ScheduleCard = PublicCard & { textTrimmed?: true };

export interface RecurringScheduleCounts {
  recurring: number;
  deferredCards: number;
  followUpCards: number;
  checkBackCards: number;
}

export interface RecurringScheduleResult {
  generatedAt: string;
  timezone: string;
  horizonDays: number;
  recurring: ScheduleEntry[];
  deferredCards: ScheduleCard[];
  followUpCards: ScheduleCard[];
  checkBackCards: ScheduleCard[];
  totalCount: number;
  counts: RecurringScheduleCounts;
  maxLimit: number;
  returned?: number;
  limit?: number | null;
  pageByteBudget?: number | null;
  cappedBy?: PageCapReason;
  hasMore?: boolean;
  nextCursor?: string | null;
}

interface ScheduleRow {
  id: string;
  bucket: 'recurring' | 'deferred' | 'followUp' | 'checkBack';
  entry?: ScheduleEntry;
  card?: ScheduleCard;
}

const RECURRING_PAGE_OVERHEAD_BYTES = responseEnvelopeOverhead(
  {
    generatedAt: '2026-01-01T00:00:00.000Z',
    timezone: 'x'.repeat(100),
    horizonDays: 366,
    recurring: [],
    deferredCards: [],
    followUpCards: [],
    checkBackCards: [],
    totalCount: 9999,
    counts: { recurring: 9999, deferredCards: 9999, followUpCards: 9999, checkBackCards: 9999 },
    maxLimit: LIST_RECURRING_MAX_LIMIT,
    returned: 50,
    limit: 50,
    pageByteBudget: 15_000,
    cappedBy: 'byte_budget',
    hasMore: true,
    nextCursor: WORST_CASE_PAGE_CURSOR,
  },
  'recurring',
);

function scheduleCursorStart(rows: readonly ScheduleRow[], cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }
  const decoded = decodeCardPageCursor(cursor);
  const idIndex = rows.findIndex((row) => row.id === decoded.lastId);
  return idIndex !== -1 ? idIndex + 1 : Math.min(decoded.offset + 1, rows.length);
}

function splitScheduleRows(rows: readonly ScheduleRow[]): {
  recurring: ScheduleEntry[];
  deferredCards: ScheduleCard[];
  followUpCards: ScheduleCard[];
  checkBackCards: ScheduleCard[];
} {
  const recurring: ScheduleEntry[] = [];
  const deferredCards: ScheduleCard[] = [];
  const followUpCards: ScheduleCard[] = [];
  const checkBackCards: ScheduleCard[] = [];
  for (const row of rows) {
    switch (row.bucket) {
      case 'recurring':
        if (row.entry !== undefined) {
          recurring.push(row.entry);
        }
        break;
      case 'deferred':
        if (row.card !== undefined) {
          deferredCards.push(row.card);
        }
        break;
      case 'followUp':
        if (row.card !== undefined) {
          followUpCards.push(row.card);
        }
        break;
      case 'checkBack':
        if (row.card !== undefined) {
          checkBackCards.push(row.card);
        }
        break;
      default: {
        const unsupported: never = row.bucket;
        throw new Error(`Unsupported schedule row: ${String(unsupported)}`);
      }
    }
  }
  return { recurring, deferredCards, followUpCards, checkBackCards };
}

export async function listRecurringCardsHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: ListRecurringCardsDeps = {},
): Promise<RecurringScheduleResult> {
  const query = parseWithSchema(
    ListRecurringCardsQuerySchema,
    rawQuery ?? {},
    'Invalid recurring schedule query',
  );
  const db = deps.db ?? getDb();
  const tz = deps.householdTimezone ?? getConfig().householdTimezone;
  const now = (deps.now ?? (() => new Date()))();

  const snap = await visibleCardsQuery(db, auth.ownerUserId).where('archived', '==', false).get();

  const recurringRaw: Array<Omit<RecurringScheduleEntry, 'card'> & { card: Card }> = [];
  const deferredRaw: Card[] = [];
  const followUpRaw: Card[] = [];
  const checkBackRaw: Card[] = [];

  for (const doc of snap.docs) {
    const card = parseStoredCard(doc.id, doc.data());
    if (card.status === 'blocked' && card.followUpAt !== null) {
      followUpRaw.push(card);
    }
    if (
      card.status !== 'done' &&
      card.nextActionReason === 'waiting_on_person' &&
      card.nextActionAt !== null
    ) {
      checkBackRaw.push(card);
    }
    if (card.recurrence !== null) {
      const nextOccurrences = projectOccurrencesWithinHorizon(
        card.recurrence,
        now,
        card.due,
        query.horizonDays,
        tz,
        card.dueHasTime,
      );
      recurringRaw.push({
        card,
        nextOccurrences,
        cadence: describeRecurrenceCadence(card.recurrence),
        cadenceLabel: describeRecurrence(card.recurrence),
        effectiveLeadDays: effectiveLeadDaysForRecurrence(
          card.recurrence,
          card.due ?? nextOccurrences[0] ?? null,
          card.lastCompletedAt,
          now,
          tz,
          card.dueHasTime,
        ),
      });
      continue;
    }

    if (isCardDeferred(card, now)) {
      deferredRaw.push(card);
    }
  }

  const visibleNoteIds = await visibleEntityIds(
    db,
    auth.ownerUserId,
    'notes',
    [
      ...deferredRaw,
      ...followUpRaw,
      ...checkBackRaw,
      ...recurringRaw.map((entry) => entry.card),
    ].flatMap((card) => card.linkedNoteIds),
  );
  const clock: CardReadClock = { now, timeZone: tz };
  const recurring: RecurringScheduleEntry[] = recurringRaw.map((entry) => ({
    ...entry,
    card: toPublicCard(entry.card, visibleNoteIds, clock),
  }));
  const deferredCards = deferredRaw.map((card) => toPublicCard(card, visibleNoteIds, clock));
  const followUpCards = followUpRaw.map((card) => toPublicCard(card, visibleNoteIds, clock));
  const checkBackCards = checkBackRaw.map((card) => toPublicCard(card, visibleNoteIds, clock));

  recurring.sort((a, b) => {
    const diff = earliestScheduleInstantMs(a) - earliestScheduleInstantMs(b);
    return diff !== 0 ? diff : a.card.id.localeCompare(b.card.id);
  });
  deferredCards.sort((a, b) => {
    const diff = Date.parse(a.deferUntil ?? '') - Date.parse(b.deferUntil ?? '');
    if (diff !== 0) {
      return diff;
    }
    return a.id.localeCompare(b.id);
  });
  followUpCards.sort((a, b) => {
    const diff = Date.parse(a.followUpAt ?? '') - Date.parse(b.followUpAt ?? '');
    if (diff !== 0) {
      return diff;
    }
    return a.id.localeCompare(b.id);
  });
  checkBackCards.sort((a, b) => {
    const diff = Date.parse(a.nextActionAt ?? '') - Date.parse(b.nextActionAt ?? '');
    if (diff !== 0) {
      return diff;
    }
    return a.id.localeCompare(b.id);
  });

  const generatedAt = now.toISOString();
  const counts: RecurringScheduleCounts = {
    recurring: recurring.length,
    deferredCards: deferredCards.length,
    followUpCards: followUpCards.length,
    checkBackCards: checkBackCards.length,
  };
  const totalCount =
    counts.recurring + counts.deferredCards + counts.followUpCards + counts.checkBackCards;
  const limit = query.limit ?? deps.defaultLimit;
  const shouldPage =
    limit !== undefined || query.cursor !== undefined || deps.maxPageBytes !== undefined;
  if (!shouldPage) {
    return {
      generatedAt,
      timezone: tz,
      horizonDays: query.horizonDays,
      recurring,
      deferredCards,
      followUpCards,
      checkBackCards,
      totalCount,
      counts,
      maxLimit: LIST_RECURRING_MAX_LIMIT,
    };
  }

  const maxPageBytes = deps.maxPageBytes;
  const pageByteBudget = maxPageBytes ?? null;
  const itemBudget =
    maxPageBytes !== undefined
      ? maxItemBytes(maxPageBytes, RECURRING_PAGE_OVERHEAD_BYTES)
      : undefined;
  const rows: ScheduleRow[] = [
    ...recurring.map((entry) => ({
      id: `r:${entry.card.id}`,
      bucket: 'recurring' as const,
      entry: itemBudget !== undefined ? fitToByteBudget(entry, itemBudget) : entry,
    })),
    ...deferredCards.map((card) => ({
      id: `d:${card.id}`,
      bucket: 'deferred' as const,
      card: itemBudget !== undefined ? fitToByteBudget(card, itemBudget) : card,
    })),
    ...followUpCards.map((card) => ({
      id: `f:${card.id}`,
      bucket: 'followUp' as const,
      card: itemBudget !== undefined ? fitToByteBudget(card, itemBudget) : card,
    })),
    ...checkBackCards.map((card) => ({
      id: `c:${card.id}`,
      bucket: 'checkBack' as const,
      card: itemBudget !== undefined ? fitToByteBudget(card, itemBudget) : card,
    })),
  ];
  const startIndex = scheduleCursorStart(rows, query.cursor);
  const remaining = rows.slice(startIndex);
  const pageLimit = limit ?? remaining.length;
  const taken =
    maxPageBytes !== undefined
      ? takeByteLimitedPage(remaining, {
          limit: pageLimit,
          maxBytes: maxPageBytes,
          byteLength: (prefix) => {
            const split = splitScheduleRows(prefix);
            const last = prefix[prefix.length - 1];
            return jsonUtf8Bytes({
              generatedAt,
              timezone: tz,
              horizonDays: query.horizonDays,
              recurring: split.recurring,
              deferredCards: split.deferredCards,
              followUpCards: split.followUpCards,
              checkBackCards: split.checkBackCards,
              totalCount,
              counts,
              maxLimit: LIST_RECURRING_MAX_LIMIT,
              returned: prefix.length,
              limit: limit ?? null,
              pageByteBudget,
              cappedBy: 'byte_budget',
              hasMore: true,
              nextCursor:
                last !== undefined
                  ? encodeCardPageCursor(last.id, startIndex + prefix.length - 1)
                  : WORST_CASE_PAGE_CURSOR,
            });
          },
        })
      : {
          items: remaining.slice(0, pageLimit),
          hasMore: remaining.length > pageLimit,
          cappedBy: (remaining.length > pageLimit ? 'limit' : null) as Exclude<
            PageCapReason,
            'scan_limit'
          >,
        };
  const split = splitScheduleRows(taken.items);
  const lastRow = taken.items[taken.items.length - 1];
  return {
    generatedAt,
    timezone: tz,
    horizonDays: query.horizonDays,
    recurring: split.recurring,
    deferredCards: split.deferredCards,
    followUpCards: split.followUpCards,
    checkBackCards: split.checkBackCards,
    totalCount,
    counts,
    maxLimit: LIST_RECURRING_MAX_LIMIT,
    returned: taken.items.length,
    limit: limit ?? null,
    pageByteBudget,
    cappedBy: taken.cappedBy,
    hasMore: taken.hasMore,
    nextCursor:
      taken.hasMore && lastRow
        ? encodeCardPageCursor(lastRow.id, startIndex + taken.items.length - 1)
        : null,
  };
}
