import type { Query } from 'firebase-admin/firestore';
import { z } from 'zod';
import { EntityIdSchema, type Activity } from '@agent-kanban/shared';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import {
  WORST_CASE_PAGE_CURSOR,
  fitToByteBudget,
  jsonUtf8Bytes,
  maxItemBytes,
  responseEnvelopeOverhead,
  takeByteLimitedPage,
} from '../../lib/responseBudget.js';
import { loadVisibleCard, visibleCollectionQuery } from '../../lib/visibility.js';
import type { AuthContext } from '../../types/express.js';
import type { ActivityPageDeps } from './deps.js';
import { parseStoredActivity } from './presenters.js';

const ActivityPaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z
    .string()
    .trim()
    .transform((v) => (v.length > 0 ? v : undefined))
    .optional(),
});

const REST_ACTIVITY_PAGE_LIMIT = 50;

export interface ActivityPage {
  activity: Array<Activity & { textTrimmed?: true }>;
  returned: number;
  hasMore: boolean;
  nextCursor: string | null;
}

const ACTIVITY_PAGE_OVERHEAD_BYTES = responseEnvelopeOverhead(
  {
    activity: [],
    returned: 100,
    hasMore: false,
    nextCursor: WORST_CASE_PAGE_CURSOR,
  },
  'activity',
);

function activityResponseBytes(entries: readonly Activity[]): number {
  const last = entries[entries.length - 1];
  return jsonUtf8Bytes({
    activity: entries,
    returned: entries.length,
    hasMore: false,
    nextCursor: last?.id ?? null,
  });
}

async function readActivityPage(
  activityQuery: Query,
  limit: number,
  maxPageBytes: number | undefined,
): Promise<ActivityPage> {
  const snap = await activityQuery.limit(limit + 1).get();
  const hasExtra = snap.docs.length > limit;
  const window = snap.docs.slice(0, limit).map((doc) => parseStoredActivity(doc.id, doc.data()));

  if (maxPageBytes === undefined) {
    const lastEntry = window[window.length - 1];
    return {
      activity: window,
      returned: window.length,
      hasMore: hasExtra,
      nextCursor: hasExtra && lastEntry ? lastEntry.id : null,
    };
  }

  const fitted = window.map((entry) =>
    fitToByteBudget(entry, maxItemBytes(maxPageBytes, ACTIVITY_PAGE_OVERHEAD_BYTES)),
  );
  const taken = takeByteLimitedPage(fitted, {
    limit,
    maxBytes: maxPageBytes,
    byteLength: activityResponseBytes,
  });
  const hasMore = taken.hasMore || hasExtra;
  const lastEntry = taken.items[taken.items.length - 1];
  return {
    activity: taken.items,
    returned: taken.items.length,
    hasMore,
    nextCursor: hasMore && lastEntry ? lastEntry.id : null,
  };
}

export async function listCardActivityHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawQuery: unknown,
  deps: ActivityPageDeps = {},
): Promise<ActivityPage> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const query = parseWithSchema(
    ActivityPaginationQuerySchema,
    rawQuery ?? {},
    'Invalid activity pagination parameters',
  );
  const db = deps.db ?? getDb();
  const limit = query.limit ?? deps.defaultLimit ?? REST_ACTIVITY_PAGE_LIMIT;

  await loadVisibleCard(db, auth.ownerUserId, cardId);

  let activityQuery = db
    .collection('activity')
    .where('cardId', '==', cardId)
    .orderBy('createdAt', 'desc');

  if (query.cursor !== undefined) {
    const cursorSnap = await db.collection('activity').doc(query.cursor).get();
    if (!cursorSnap.exists) {
      throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
    }
    const cursorEntry = parseStoredActivity(cursorSnap.id, cursorSnap.data() ?? {});
    if (cursorEntry.cardId !== cardId) {
      throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
    }
    activityQuery = activityQuery.startAfter(cursorSnap);
  }

  return readActivityPage(activityQuery, limit, deps.maxPageBytes);
}

export async function listGlobalActivityHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: ActivityPageDeps = {},
): Promise<ActivityPage> {
  const query = parseWithSchema(
    ActivityPaginationQuerySchema,
    rawQuery ?? {},
    'Invalid activity pagination parameters',
  );
  const db = deps.db ?? getDb();
  const limit = query.limit ?? deps.defaultLimit ?? REST_ACTIVITY_PAGE_LIMIT;

  let activityQuery = visibleCollectionQuery(db.collection('activity'), auth.ownerUserId).orderBy(
    'createdAt',
    'desc',
  );

  if (query.cursor !== undefined) {
    const cursorSnap = await db.collection('activity').doc(query.cursor).get();
    if (!cursorSnap.exists) {
      throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
    }
    const cursorEntry = parseStoredActivity(cursorSnap.id, cursorSnap.data() ?? {});
    if (!cursorEntry.visibleToUserIds.includes(auth.ownerUserId)) {
      throw new AppError(400, 'INVALID_CURSOR', 'Invalid pagination cursor');
    }
    activityQuery = activityQuery.startAfter(cursorSnap);
  }

  return readActivityPage(activityQuery, limit, deps.maxPageBytes);
}
