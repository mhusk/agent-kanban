import { z } from 'zod';
import {
  CardStatusSchema,
  EntityIdSchema,
  isCardDeferred,
  normalizeTag,
  type CardStatus,
  type CompactCard,
  type PublicCard,
} from '@agent-kanban/shared';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import {
  CARD_PUBLIC_STORED_FIELDS,
  COMPACT_LIST_CARD_FIELDS,
  parseStoredCard,
  selectQueryFields,
  visibleCardsQuery,
} from '../../lib/visibility.js';
import type { AuthContext } from '../../types/express.js';
import { resolveUserIdentifierMap } from '../users.js';
import { dedupeStrings, parseDateFilterMs, type ListCardsHandlerDeps } from './deps.js';
import { paginateWindowByBytes, resolveCursorStartIndex } from './pagination.js';
import { presentPublicCards, toCompactCard } from './presenters.js';
import { listCardComparator, type CardReadClock } from './sorting.js';

const ListCardsQuerySchema = z.object({
  status: z.string().trim().min(1).optional(),
  tag: z.string().trim().min(1).optional(),
  assignedTo: EntityIdSchema.optional(),
  awareOf: EntityIdSchema.optional(),
  dueBefore: z.string().trim().min(1).optional(),
  dueAfter: z.string().trim().min(1).optional(),
  updatedSince: z.string().trim().min(1).optional(),
  archived: z.enum(['true', 'false', 'all']).optional().default('false'),
  sort: z.enum(['priority', 'updated']).optional(),
  includeDeferred: z.enum(['true', 'false']).optional(),
  hasRecurrence: z.enum(['true', 'false']).optional(),
  view: z.enum(['compact', 'full']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().trim().min(1).optional(),
});

export async function listCardsHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: ListCardsHandlerDeps = {},
): Promise<{
  cards: Array<PublicCard | CompactCard>;
  compact: boolean;
  returned: number;
  limit: number | null;
  nextCursor: string | null;
  hasMore: boolean;
  totalCount: number;
}> {
  const query = parseWithSchema(ListCardsQuerySchema, rawQuery ?? {}, 'Invalid card list filters');
  const db = deps.db ?? getDb();
  const now = (deps.now ?? (() => new Date()))();
  const timeZone = deps.householdTimezone ?? getConfig().householdTimezone;
  const clock: CardReadClock = { now, timeZone };
  const view = query.view ?? deps.defaultView ?? 'full';
  const compact = view === 'compact';

  let statusFilter: CardStatus[] | undefined;
  if (query.status !== undefined) {
    const rawStatuses = query.status
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (rawStatuses.length === 0) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Status filter cannot be empty');
    }
    statusFilter = rawStatuses.map((s) =>
      parseWithSchema(CardStatusSchema, s, `Invalid status filter "${s}"`),
    );
  }

  const dueBeforeMs =
    query.dueBefore !== undefined ? parseDateFilterMs(query.dueBefore, 'end') : undefined;
  const dueAfterMs =
    query.dueAfter !== undefined ? parseDateFilterMs(query.dueAfter, 'start') : undefined;
  const updatedSinceMs =
    query.updatedSince !== undefined ? parseDateFilterMs(query.updatedSince, 'start') : undefined;
  const tagFilter = query.tag !== undefined ? normalizeTag(query.tag) : undefined;
  const queryingTodoOnly = statusFilter?.length === 1 && statusFilter[0] === 'todo';
  const includeDeferred =
    query.includeDeferred !== undefined ? query.includeDeferred === 'true' : !queryingTodoOnly;

  let firestoreQuery = visibleCardsQuery(db, auth.ownerUserId);

  if (query.archived !== 'all') {
    firestoreQuery = firestoreQuery.where('archived', '==', query.archived === 'true');
  }

  const uniqueStatuses = statusFilter ? dedupeStrings(statusFilter) : undefined;
  if (uniqueStatuses !== undefined) {
    if (uniqueStatuses.length === 1) {
      firestoreQuery = firestoreQuery.where('status', '==', uniqueStatuses[0]);
    } else if (uniqueStatuses.length > 1 && uniqueStatuses.length < 4) {
      firestoreQuery = firestoreQuery.where('status', 'in', uniqueStatuses);
    }
  }

  firestoreQuery = selectQueryFields(
    firestoreQuery,
    compact ? COMPACT_LIST_CARD_FIELDS : CARD_PUBLIC_STORED_FIELDS,
  );

  const userIdentifiersToResolve: string[] = [];
  if (query.assignedTo !== undefined) {
    userIdentifiersToResolve.push(query.assignedTo);
  }
  if (query.awareOf !== undefined) {
    userIdentifiersToResolve.push(query.awareOf);
  }

  const [resolvedUsers, snap] = await Promise.all([
    resolveUserIdentifierMap(userIdentifiersToResolve, db),
    firestoreQuery.get(),
  ]);
  const assignedToFilter =
    query.assignedTo !== undefined ? resolvedUsers.get(query.assignedTo) : undefined;
  const awareOfFilter = query.awareOf !== undefined ? resolvedUsers.get(query.awareOf) : undefined;

  const cards = snap.docs
    .map((doc) => parseStoredCard(doc.id, doc.data()))
    .filter((card) => {
      if (statusFilter && !statusFilter.includes(card.status)) {
        return false;
      }
      if (tagFilter !== undefined && !card.tags.some((tag) => normalizeTag(tag) === tagFilter)) {
        return false;
      }
      if (assignedToFilter !== undefined && !card.assignedUserIds.includes(assignedToFilter)) {
        return false;
      }
      if (awareOfFilter !== undefined && !card.awareUserIds.includes(awareOfFilter)) {
        return false;
      }
      if (dueBeforeMs !== undefined) {
        if (card.due === null || Date.parse(card.due) > dueBeforeMs) {
          return false;
        }
      }
      if (dueAfterMs !== undefined) {
        if (card.due === null || Date.parse(card.due) < dueAfterMs) {
          return false;
        }
      }
      if (updatedSinceMs !== undefined && Date.parse(card.updatedAt) < updatedSinceMs) {
        return false;
      }
      if (!includeDeferred && isCardDeferred(card, now)) {
        return false;
      }
      if (query.hasRecurrence === 'true' && card.recurrence === null) {
        return false;
      }
      if (query.hasRecurrence === 'false' && card.recurrence !== null) {
        return false;
      }
      return true;
    });

  cards.sort(
    listCardComparator({
      statusFilter,
      sort: query.sort,
      allDeferred: cards.length > 0 && cards.every((card) => isCardDeferred(card, now)),
      now,
      timeZone,
    }),
  );

  const effectiveLimit = query.limit ?? deps.defaultLimit;
  const shouldPaginate =
    effectiveLimit !== undefined || query.cursor !== undefined || deps.maxPageBytes !== undefined;

  if (!shouldPaginate) {
    const projected = compact
      ? cards.map((card) => toCompactCard(card, clock))
      : await presentPublicCards(db, auth.ownerUserId, cards, clock);
    return {
      cards: projected,
      compact,
      returned: projected.length,
      limit: null,
      nextCursor: null,
      hasMore: false,
      totalCount: projected.length,
    };
  }

  const startIndex = resolveCursorStartIndex(cards, query.cursor);
  const candidateCards =
    effectiveLimit !== undefined
      ? cards.slice(startIndex, startIndex + effectiveLimit)
      : cards.slice(startIndex);
  const projectedCandidates = compact
    ? candidateCards.map((card) => toCompactCard(card, clock))
    : await presentPublicCards(db, auth.ownerUserId, candidateCards, clock);

  const page = paginateWindowByBytes(projectedCandidates, {
    startIndex,
    totalCount: cards.length,
    limit: effectiveLimit,
    maxBytes: deps.maxPageBytes,
    baseOverheadBytes: 240,
  });

  return {
    cards: page.items,
    compact,
    returned: page.items.length,
    limit: effectiveLimit ?? null,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    totalCount: page.totalCount,
  };
}
