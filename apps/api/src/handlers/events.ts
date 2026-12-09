import { z } from 'zod';
import { EventSchema, EventTypeSchema, IsoDateTimeSchema, type Event } from '@agent-kanban/shared';
import { AppError, parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import type { AuthContext } from '../types/express.js';
import type { HandlerDeps } from './cards.js';

export const ListEventsQuerySchema = z.object({
  since: z
    .string()
    .trim()
    .transform((v) => (v.length > 0 ? v : undefined))
    .optional(),
  limit: z.coerce.number().int().min(1).max(100).optional().default(50),
  type: EventTypeSchema.optional(),
});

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

export async function listEventsHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: HandlerDeps = {},
): Promise<{ events: Event[]; nextCursor: string | null; hasMore: boolean }> {
  const query = parseWithSchema(
    ListEventsQuerySchema,
    rawQuery ?? {},
    'Invalid event list parameters',
  );
  const db = deps.db ?? getDb();

  let firestoreQuery = db
    .collection('events')
    .where('visibleToUserIds', 'array-contains', auth.ownerUserId)
    .orderBy('createdAt', 'asc');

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

  const snap = await firestoreQuery.limit(query.limit + 1).get();
  const hasMore = snap.docs.length > query.limit;
  const pageDocs = hasMore ? snap.docs.slice(0, query.limit) : snap.docs;
  const events = pageDocs.map((doc) => parseStoredEvent(doc.id, doc.data()));
  const lastEvent = events[events.length - 1];
  return {
    events,
    nextCursor: lastEvent ? lastEvent.id : (query.since ?? null),
    hasMore,
  };
}
