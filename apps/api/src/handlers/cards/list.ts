import { z } from 'zod';
import {
  CardStatusSchema,
  EntityIdSchema,
  isCardDeferred,
  normalizeTag,
  type Card,
  type CardStatus,
  type CompactCard,
  type PublicCard,
} from '@agent-kanban/shared';
import type { CollectionReference, Firestore, Query } from 'firebase-admin/firestore';
import { getConfig } from '../../config.js';
import { scanByPriority, scanByUpdatedAt } from '../../lib/boundedScan.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import {
  CARD_PUBLIC_STORED_FIELDS,
  COMPACT_LIST_CARD_FIELDS,
  LIST_SCAN_CARD_FIELDS,
  parseStoredCard,
} from '../../lib/visibility.js';
import { visibleEntityIds } from '../../services/noteLinks.js';
import type { AuthContext } from '../../types/express.js';
import { resolveUserIdentifierMap } from '../users.js';
import { dedupeStrings, parseDateFilterMs, type ListCardsHandlerDeps } from './deps.js';
import {
  decodeScanCursor,
  finalizeBoundedScanPage,
  paginateWindowByBytes,
  resolveBoundedScanWindow,
} from './pagination.js';
import { presentPublicCards, toCompactCard, toPublicCard } from './presenters.js';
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

async function hydrateFullCardsAndNoteVisibility(
  db: Firestore,
  cardsCol: CollectionReference,
  ownerUserId: string,
  candidates: readonly Card[],
): Promise<{ cards: Card[]; visibleNoteIds: Set<string> }> {
  const queriedNoteIds = new Set<string>();
  for (const card of candidates) {
    for (const noteId of card.linkedNoteIds) {
      queriedNoteIds.add(noteId);
    }
  }

  const chunks: Card[][] = [];
  for (let offset = 0; offset < candidates.length; offset += 100) {
    chunks.push(candidates.slice(offset, offset + 100));
  }

  const [chunkSnaps, visibleNoteIds] = await Promise.all([
    Promise.all(
      chunks.map((slice) => {
        const refs = slice.map((card) => cardsCol.doc(card.id));
        return db.getAll(...refs, { fieldMask: [...CARD_PUBLIC_STORED_FIELDS] });
      }),
    ),
    visibleEntityIds(db, ownerUserId, 'notes', [...queriedNoteIds]),
  ]);

  const hydratedById = new Map<string, Card>();
  const missingNoteIds: string[] = [];
  const seenMissingNoteIds = new Set<string>();
  for (const snaps of chunkSnaps) {
    for (const snap of snaps) {
      if (!snap.exists) {
        continue;
      }
      const card = parseStoredCard(snap.id, snap.data() ?? {});
      if (!card.visibleToUserIds.includes(ownerUserId)) {
        continue;
      }
      hydratedById.set(card.id, card);
      for (const noteId of card.linkedNoteIds) {
        if (!queriedNoteIds.has(noteId) && !seenMissingNoteIds.has(noteId)) {
          seenMissingNoteIds.add(noteId);
          missingNoteIds.push(noteId);
        }
      }
    }
  }

  if (missingNoteIds.length > 0) {
    const extraVisible = await visibleEntityIds(db, ownerUserId, 'notes', missingNoteIds);
    for (const noteId of extraVisible) {
      visibleNoteIds.add(noteId);
    }
  }

  const cards: Card[] = [];
  for (const candidate of candidates) {
    const hydrated = hydratedById.get(candidate.id);
    if (hydrated !== undefined) {
      cards.push(hydrated);
    }
  }
  return { cards, visibleNoteIds };
}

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

  const effectiveLimit = query.limit ?? deps.defaultLimit;
  const shouldPaginate =
    effectiveLimit !== undefined || query.cursor !== undefined || deps.maxPageBytes !== undefined;
  const decodedCursor = query.cursor !== undefined ? decodeScanCursor(query.cursor) : undefined;

  const cardsCol = db.collection('cards');
  const canUseTwoPhase =
    !compact &&
    shouldPaginate &&
    typeof (db as Partial<Firestore>).getAll === 'function' &&
    typeof (cardsCol as unknown as Partial<Query>).select === 'function';

  const selectFields = compact
    ? COMPACT_LIST_CARD_FIELDS
    : canUseTwoPhase
      ? LIST_SCAN_CARD_FIELDS
      : CARD_PUBLIC_STORED_FIELDS;

  const uniqueStatuses = statusFilter ? dedupeStrings(statusFilter) : undefined;
  const onlyStatus = uniqueStatuses?.length === 1 ? uniqueStatuses[0] : undefined;
  const usePriorityScan =
    query.archived !== 'all' &&
    uniqueStatuses !== undefined &&
    uniqueStatuses.length >= 1 &&
    uniqueStatuses.length < 4 &&
    (query.sort === 'priority' ||
      (query.sort === undefined && onlyStatus !== undefined && onlyStatus !== 'done'));

  const userIdentifiersToResolve: string[] = [];
  if (query.assignedTo !== undefined) {
    userIdentifiersToResolve.push(query.assignedTo);
  }
  if (query.awareOf !== undefined) {
    userIdentifiersToResolve.push(query.awareOf);
  }

  const [resolvedUsers, scan] = await Promise.all([
    resolveUserIdentifierMap(userIdentifiersToResolve, db),
    usePriorityScan
      ? scanByPriority(cardsCol, {
          ownerUserId: auth.ownerUserId,
          archived: query.archived === 'true',
          statuses: uniqueStatuses,
          maxDocs: deps.maxDocsScanned,
          resumeId: decodedCursor?.resumeId,
          selectFields,
        })
      : scanByUpdatedAt(cardsCol, {
          ownerUserId: auth.ownerUserId,
          archived: query.archived,
          maxDocs: deps.maxDocsScanned,
          resumeId: decodedCursor?.resumeId,
          selectFields,
        }),
  ]);
  const assignedToFilter =
    query.assignedTo !== undefined ? resolvedUsers.get(query.assignedTo) : undefined;
  const awareOfFilter = query.awareOf !== undefined ? resolvedUsers.get(query.awareOf) : undefined;

  const cards = scan.docs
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

  if (!shouldPaginate) {
    const projected = compact
      ? cards.map((card) => toCompactCard(card, clock))
      : await presentPublicCards(db, auth.ownerUserId, cards, clock);
    if (scan.exhausted) {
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
    const finalized = finalizeBoundedScanPage(
      {
        items: projected,
        nextCursor: null,
        hasMore: false,
        totalCount: projected.length,
      },
      {
        decoded: decodedCursor,
        windowResumeId: decodedCursor?.resumeId,
        exhausted: scan.exhausted,
        resumeAfterId: scan.resumeAfterId,
      },
    );
    return {
      cards: finalized.items,
      compact,
      returned: finalized.items.length,
      limit: null,
      nextCursor: finalized.nextCursor,
      hasMore: finalized.hasMore,
      totalCount: finalized.totalCount,
    };
  }

  const window = resolveBoundedScanWindow(cards, {
    cursor: query.cursor,
    windowResumeId: decodedCursor?.resumeId,
    limit: effectiveLimit,
  });

  let projectedCandidates: Array<PublicCard | CompactCard>;
  if (window.candidates.length === 0) {
    projectedCandidates = [];
  } else if (compact) {
    projectedCandidates = window.candidates.map((card) => toCompactCard(card, clock));
  } else if (canUseTwoPhase) {
    const { cards: hydratedCards, visibleNoteIds } = await hydrateFullCardsAndNoteVisibility(
      db,
      cardsCol,
      auth.ownerUserId,
      window.candidates,
    );
    projectedCandidates = hydratedCards.map((card) => toPublicCard(card, visibleNoteIds, clock));
  } else {
    projectedCandidates = await presentPublicCards(db, auth.ownerUserId, window.candidates, clock);
  }

  const droppedCount = window.candidates.length - projectedCandidates.length;
  const page = paginateWindowByBytes(projectedCandidates, {
    startIndex: window.startIndex,
    totalCount: cards.length - droppedCount,
    limit: effectiveLimit,
    maxBytes: deps.maxPageBytes,
    baseOverheadBytes: 240,
  });
  const finalized = finalizeBoundedScanPage(page, {
    decoded: window.decoded,
    windowResumeId: decodedCursor?.resumeId,
    exhausted: scan.exhausted,
    resumeAfterId: scan.resumeAfterId,
  });

  return {
    cards: finalized.items,
    compact,
    returned: finalized.items.length,
    limit: effectiveLimit ?? null,
    nextCursor: finalized.nextCursor,
    hasMore: finalized.hasMore,
    totalCount: finalized.totalCount,
  };
}
