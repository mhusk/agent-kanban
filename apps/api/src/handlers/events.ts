import { z } from 'zod';
import { EventSchema, EventTypeSchema, IsoDateTimeSchema, type Event } from '@agent-kanban/shared';
import { AppError, parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import {
  fitToByteBudget,
  jsonUtf8Bytes,
  maxItemBytes,
  responseEnvelopeOverhead,
  takeByteLimitedPage,
  WORST_CASE_PAGE_CURSOR,
} from '../lib/responseBudget.js';
import { visibleCollectionQuery } from '../lib/visibility.js';
import type { AuthContext } from '../types/express.js';
import type { HandlerDeps } from './cards.js';

function optionalCursorField() {
  return z
    .string()
    .trim()
    .transform((value) => (value.length > 0 ? value : undefined))
    .optional();
}

export const ListEventsQuerySchema = z
  .object({
    since: optionalCursorField(),
    cursor: optionalCursorField(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    type: EventTypeSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.cursor !== undefined && value.since !== undefined && value.cursor !== value.since) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '"cursor" and "since" cannot have different values',
        path: ['cursor'],
      });
    }
  })
  .transform((value) => ({
    since: value.cursor ?? value.since,
    limit: value.limit,
    type: value.type,
  }));

export function parseStoredEvent(id: string, rawData: Record<string, unknown>): Event {
  const parsed = EventSchema.safeParse({
    ...rawData,
    id,
  });
  if (!parsed.success) {
    throw new AppError(
      500,
      'INVALID_EVENT_RECORD',
      `Stored event "${id}" failed schema validation`,
    );
  }
  return parsed.data;
}

const REST_EVENT_PAGE_LIMIT = 50;

export interface ListEventsDeps extends HandlerDeps {
  defaultLimit?: number;
  maxPageBytes?: number;
}

export interface EventPage {
  events: Array<Event & { textTrimmed?: true }>;
  returned: number;
  nextCursor: string | null;
  hasMore: boolean;
}

const EVENT_PAGE_OVERHEAD_BYTES = responseEnvelopeOverhead(
  {
    events: [],
    returned: 100,
    hasMore: false,
    nextCursor: WORST_CASE_PAGE_CURSOR,
  },
  'events',
);

function eventResponseBytes(events: readonly Event[], resumeCursor: string | null): number {
  const last = events[events.length - 1];
  return jsonUtf8Bytes({
    events,
    returned: events.length,
    hasMore: false,
    nextCursor: last?.id ?? resumeCursor,
  });
}

export async function listEventsHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: ListEventsDeps = {},
): Promise<EventPage> {
  const query = parseWithSchema(
    ListEventsQuerySchema,
    rawQuery ?? {},
    'Invalid event list parameters',
  );
  const db = deps.db ?? getDb();
  const limit = query.limit ?? deps.defaultLimit ?? REST_EVENT_PAGE_LIMIT;

  let firestoreQuery = visibleCollectionQuery(db.collection('events'), auth.ownerUserId).orderBy(
    'createdAt',
    'asc',
  );

  if (query.type !== undefined) {
    // Filtered polls use the events composite index on visibleToUserIds, type, and createdAt.
    // Apply the equality filter before startAfter; the SDK rejects where() after a cursor.
    firestoreQuery = firestoreQuery.where('type', '==', query.type);
  }

  if (query.since !== undefined) {
    const cursorSnap = await db.collection('events').doc(query.since).get();
    if (cursorSnap.exists) {
      const cursorEvent = parseStoredEvent(cursorSnap.id, cursorSnap.data() ?? {});
      if (!cursorEvent.visibleToUserIds.includes(auth.ownerUserId)) {
        throw new AppError(400, 'INVALID_CURSOR', 'Invalid events cursor');
      }
      firestoreQuery = firestoreQuery.startAfter(cursorSnap);
    } else if (IsoDateTimeSchema.safeParse(query.since).success) {
      firestoreQuery = firestoreQuery.where('createdAt', '>', query.since);
    } else {
      throw new AppError(400, 'INVALID_CURSOR', 'Invalid events cursor');
    }
  }

  const snap = await firestoreQuery.limit(limit + 1).get();
  const hasExtra = snap.docs.length > limit;
  const window = snap.docs.slice(0, limit).map((doc) => parseStoredEvent(doc.id, doc.data()));
  const resumeCursor = query.since ?? null;

  if (deps.maxPageBytes === undefined) {
    const lastEvent = window[window.length - 1];
    return {
      events: window,
      returned: window.length,
      nextCursor: lastEvent ? lastEvent.id : resumeCursor,
      hasMore: hasExtra,
    };
  }

  const maxPageBytes = deps.maxPageBytes;
  const fitted = window.map((event) =>
    fitToByteBudget(event, maxItemBytes(maxPageBytes, EVENT_PAGE_OVERHEAD_BYTES)),
  );
  const taken = takeByteLimitedPage(fitted, {
    limit,
    maxBytes: maxPageBytes,
    byteLength: (prefix) => eventResponseBytes(prefix, resumeCursor),
  });
  const hasMore = taken.hasMore || hasExtra;
  const lastEvent = taken.items[taken.items.length - 1];
  return {
    events: taken.items,
    returned: taken.items.length,
    nextCursor: lastEvent ? lastEvent.id : resumeCursor,
    hasMore,
  };
}
