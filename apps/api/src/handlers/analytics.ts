import {
  ActivitySchema,
  WeeklyAnalyticsQuerySchema,
  WeeklyAnalyticsResponseSchema,
  buildMondayWeekBuckets,
  computeWeeklyAnalytics,
  normalizeTag,
  type Activity,
  type AnalyticsActivityInput,
  type AnalyticsCardInput,
  type Card,
  type WeeklyAnalyticsResponse,
} from '@agent-kanban/shared';
import type { Firestore } from 'firebase-admin/firestore';
import { getConfig } from '../config.js';
import { AppError, parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import { visibleCardsQuery, visibleCollectionQuery } from '../lib/visibility.js';
import type { AuthContext } from '../types/express.js';
import { parseStoredCard, type HandlerDeps } from './cards.js';

const CARD_FETCH_CHUNK = 100;

function parseStoredActivity(id: string, rawData: Record<string, unknown>): Activity {
  const parsed = ActivitySchema.safeParse({ ...rawData, id });
  if (!parsed.success) {
    throw new AppError(
      500,
      'INVALID_ACTIVITY_RECORD',
      `Stored activity "${id}" failed schema validation`,
    );
  }
  return parsed.data;
}

function toAnalyticsCard(card: Card): AnalyticsCardInput {
  return {
    id: card.id,
    title: card.title,
    status: card.status,
    tags: card.tags,
    assignedUserIds: card.assignedUserIds,
    archived: card.archived,
    recurrence: card.recurrence,
    deferUntil: card.deferUntil,
    followUpAt: card.followUpAt,
    nextActionAt: card.nextActionAt,
    nextActionReason: card.nextActionReason,
    due: card.due,
    dueHasTime: card.dueHasTime,
    enteredStatusAt: card.enteredStatusAt,
    lastTouchedAt: card.lastTouchedAt,
  };
}

function toAnalyticsActivity(activity: Activity): AnalyticsActivityInput {
  return {
    id: activity.id,
    cardId: activity.cardId,
    actorId: activity.actorId,
    action: activity.action,
    diff: activity.diff,
    createdAt: activity.createdAt,
  };
}

async function loadVisibleCardsById(
  db: Firestore,
  ids: readonly string[],
  ownerUserId: string,
): Promise<Card[]> {
  const unique = [...new Set(ids)];
  const cards: Card[] = [];
  for (let index = 0; index < unique.length; index += CARD_FETCH_CHUNK) {
    const refs = unique
      .slice(index, index + CARD_FETCH_CHUNK)
      .map((id) => db.collection('cards').doc(id));
    if (refs.length === 0) {
      continue;
    }
    const snaps = await db.getAll(...refs);
    for (const snap of snaps) {
      if (!snap.exists) {
        continue;
      }
      const card = parseStoredCard(snap.id, snap.data() ?? {});
      if (card.visibleToUserIds.includes(ownerUserId)) {
        cards.push(card);
      }
    }
  }
  return cards;
}

export async function weeklyAnalyticsHandler(
  auth: AuthContext,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<WeeklyAnalyticsResponse> {
  const query = parseWithSchema(
    WeeklyAnalyticsQuerySchema,
    rawInput ?? {},
    'Invalid analytics query',
  );
  const timezone = deps.householdTimezone ?? getConfig().householdTimezone;
  const now = deps.now ? deps.now() : new Date();
  const buckets = buildMondayWeekBuckets(now, timezone, query.weeks);
  if (
    query.weekStart !== undefined &&
    !buckets.some((bucket) => bucket.weekStart === query.weekStart)
  ) {
    throw new AppError(400, 'VALIDATION_ERROR', 'weekStart is outside the requested window');
  }

  const windowStart = buckets[0];
  if (!windowStart) {
    throw new AppError(500, 'INTERNAL_ERROR', 'Unable to build the analytics window');
  }
  const windowStartIso = new Date(windowStart.startMs).toISOString();
  const assignedTo = query.assignedTo === 'me' ? auth.ownerUserId : (query.assignedTo ?? null);
  const tag = query.tag === undefined ? null : normalizeTag(query.tag);

  const db = deps.db ?? getDb();
  const [cardSnap, activitySnap] = await Promise.all([
    visibleCardsQuery(db, auth.ownerUserId).where('archived', '==', false).get(),
    visibleCollectionQuery(db.collection('activity'), auth.ownerUserId)
      .where('createdAt', '>=', windowStartIso)
      .orderBy('createdAt', 'desc')
      .get(),
  ]);

  const activeCards = cardSnap.docs
    .map((doc) => parseStoredCard(doc.id, doc.data()))
    .filter((card) => card.visibleToUserIds.includes(auth.ownerUserId));
  const activeIds = new Set(activeCards.map((card) => card.id));
  const activities = activitySnap.docs
    .map((doc) => parseStoredActivity(doc.id, doc.data()))
    .filter((entry) => entry.visibleToUserIds.includes(auth.ownerUserId));
  const missingIds = activities
    .map((entry) => entry.cardId)
    .filter((cardId) => !activeIds.has(cardId));
  const archivedCards = await loadVisibleCardsById(db, missingIds, auth.ownerUserId);

  const response = computeWeeklyAnalytics({
    now,
    timezone,
    weeks: query.weeks,
    ...(query.weekStart !== undefined ? { weekStart: query.weekStart } : {}),
    assignedToUserId: assignedTo,
    tag,
    thresholds: {
      doingStaleDays: query.doingStaleDays,
      blockedNoFollowUpStaleDays: query.blockedNoFollowUpStaleDays,
      blockedStaleDays: query.blockedStaleDays,
      todoStaleDays: query.todoStaleDays,
    },
    cards: [...activeCards, ...archivedCards].map(toAnalyticsCard),
    activities: activities.map(toAnalyticsActivity),
  });

  return WeeklyAnalyticsResponseSchema.parse(response);
}
