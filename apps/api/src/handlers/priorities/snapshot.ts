import { z } from 'zod';
import {
  CommentSchema,
  UserSchema,
  isCardDeferred,
  isDueSoon,
  isOverdue,
  type Card,
  type Comment,
  type CompactSnapshotCard,
  type PublicCard,
  type User,
} from '@agent-kanban/shared';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import {
  COMPACT_SNAPSHOT_CARD_FIELDS,
  CARD_PUBLIC_STORED_FIELDS,
  selectQueryFields,
  visibleCardsQuery,
} from '../../lib/visibility.js';
import { visibleEntityIds } from '../../services/noteLinks.js';
import type { AuthContext } from '../../types/express.js';
import {
  compareTodoCardsByEffectivePriority,
  compareUpdatedDesc,
  paginateWindowByBytes,
  parseStoredCard,
  resolveCursorStartIndex,
  toCompactCard,
  toPublicCard,
  type CompleteCardHandlerDeps,
} from '../cards.js';
import { aggregateTagSummaries } from '../tags.js';

export interface SnapshotCardSummary extends PublicCard {
  isOverdue: boolean;
  isDueSoon: boolean;
  checklistCounts: { checked: number; total: number };
  linkCount: number;
  latestComment: Comment | null;
}

export interface WorkspaceSnapshotTagSummary {
  tag: string;
  openCount: number;
}

const WorkspaceSnapshotQuerySchema = z.object({
  view: z.enum(['compact', 'full']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.string().trim().min(1).optional(),
});

export interface WorkspaceSnapshotDeps extends CompleteCardHandlerDeps {
  query?: unknown;
  defaultView?: 'compact' | 'full';
  defaultLimit?: number;
  maxPageBytes?: number;
}

export interface WorkspaceSnapshotResult {
  generatedAt: string;
  timezone: string;
  ownerUserId: string;
  users: User[];
  counts: {
    todo: number;
    doing: number;
    blocked: number;
    done: number;
    open: number;
    deferred: number;
    recurring: number;
  };
  tags: WorkspaceSnapshotTagSummary[];
  cards: Array<SnapshotCardSummary | CompactSnapshotCard>;
  deferredCards: Array<SnapshotCardSummary | CompactSnapshotCard>;
  compact: boolean;
  returned: number;
  limit: number | null;
  nextCursor: string | null;
  hasMore: boolean;
  totalOpenCount: number;
}

function summarizeChecklistCounts(card: Card): { checked: number; total: number } {
  let checked = 0;
  let total = 0;
  for (const chk of card.checklists) {
    for (const item of chk.items) {
      total += 1;
      if (item.checked) {
        checked += 1;
      }
    }
  }
  return { checked, total };
}

export async function workspaceSnapshotHandler(
  auth: AuthContext,
  deps: WorkspaceSnapshotDeps = {},
): Promise<WorkspaceSnapshotResult> {
  const query = parseWithSchema(
    WorkspaceSnapshotQuerySchema,
    deps.query ?? {},
    'Invalid workspace snapshot parameters',
  );
  const view = query.view ?? deps.defaultView ?? 'full';
  const compact = view === 'compact';
  const db = deps.db ?? getDb();
  const tz = deps.householdTimezone ?? getConfig().householdTimezone;
  const now = (deps.now ?? (() => new Date()))();
  const clock = { now, timeZone: tz };

  const cardsQuery = selectQueryFields(
    visibleCardsQuery(db, auth.ownerUserId).where('archived', '==', false),
    compact ? COMPACT_SNAPSHOT_CARD_FIELDS : CARD_PUBLIC_STORED_FIELDS,
  );

  const [cardsSnap, usersSnap] = await Promise.all([
    cardsQuery.get(),
    db.collection('users').get(),
  ]);

  const users = usersSnap.docs
    .map((doc) => {
      const parsed = UserSchema.safeParse({ ...doc.data(), id: doc.id });
      if (!parsed.success) {
        throw new AppError(500, 'INVALID_USER_RECORD', `Invalid user document "${doc.id}"`);
      }
      return parsed.data;
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  const explicitZeroCommentIds = new Set<string>();
  const allCards = cardsSnap.docs.map((doc) => {
    const raw = doc.data();
    // Only skip comment subcollection reads when the stored field is explicitly 0,
    // not when a legacy card omits commentCount and Zod defaults it to 0.
    if (!compact && raw.commentCount === 0) {
      explicitZeroCommentIds.add(doc.id);
    }
    return parseStoredCard(doc.id, raw);
  });

  const deferredSource = allCards
    .filter((card) => isCardDeferred(card, now))
    .sort((a, b) => {
      const diff = Date.parse(a.deferUntil ?? '') - Date.parse(b.deferUntil ?? '');
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });
  const deferredIds = new Set(deferredSource.map((card) => card.id));

  const todoCards = allCards
    .filter((card) => card.status === 'todo' && !deferredIds.has(card.id))
    .sort(compareTodoCardsByEffectivePriority(now, tz));
  const doingCards = allCards
    .filter((card) => card.status === 'doing' && !deferredIds.has(card.id))
    .sort(compareUpdatedDesc);
  const blockedCards = allCards
    .filter((card) => card.status === 'blocked' && !deferredIds.has(card.id))
    .sort(compareUpdatedDesc);
  const doneCount = allCards.filter(
    (card) => card.status === 'done' && !deferredIds.has(card.id),
  ).length;

  const openCards = [...todoCards, ...doingCards, ...blockedCards];
  const tags = aggregateTagSummaries(allCards).map((summary) => ({
    tag: summary.tag,
    openCount: summary.openCount,
  }));

  const effectiveLimit = query.limit ?? deps.defaultLimit;
  const shouldPaginate =
    effectiveLimit !== undefined || query.cursor !== undefined || deps.maxPageBytes !== undefined;
  const includeDeferredItems = !shouldPaginate || query.cursor === undefined;

  const startIndex = shouldPaginate ? resolveCursorStartIndex(openCards, query.cursor) : 0;
  const candidateOpenCards =
    shouldPaginate && effectiveLimit !== undefined
      ? openCards.slice(startIndex, startIndex + effectiveLimit)
      : openCards.slice(startIndex);

  let projectedOpenCards: Array<SnapshotCardSummary | CompactSnapshotCard>;
  let projectedDeferredCards: Array<SnapshotCardSummary | CompactSnapshotCard>;

  if (compact) {
    const toCompactSummary = (card: Card): CompactSnapshotCard => ({
      ...toCompactCard(card, clock),
      isOverdue: isOverdue(card, now, tz),
      isDueSoon: isDueSoon(card, now, tz, 2),
      checklistCounts: summarizeChecklistCounts(card),
      linkCount: card.links.length,
    });
    projectedOpenCards = candidateOpenCards.map(toCompactSummary);
    projectedDeferredCards = includeDeferredItems ? deferredSource.map(toCompactSummary) : [];
  } else {
    const deferredForComments = includeDeferredItems ? deferredSource : [];
    const summaryCards = [...candidateOpenCards, ...deferredForComments];
    const cardsNeedingComments = summaryCards.filter(
      (card) => !explicitZeroCommentIds.has(card.id),
    );

    const [visibleNoteIds, latestCommentEntries] = await Promise.all([
      visibleEntityIds(
        db,
        auth.ownerUserId,
        'notes',
        summaryCards.flatMap((card) => card.linkedNoteIds),
      ),
      Promise.all(
        cardsNeedingComments.map(async (card) => {
          const commentSnap = await db
            .collection('cards')
            .doc(card.id)
            .collection('comments')
            .orderBy('createdAt', 'desc')
            .limit(1)
            .get();
          const commentDoc = commentSnap.docs[0];
          let latestComment: Comment | null = null;
          if (commentDoc) {
            const parsed = CommentSchema.safeParse({ ...commentDoc.data(), id: commentDoc.id });
            if (parsed.success) {
              latestComment = parsed.data;
            }
          }
          return [card.id, latestComment] as const;
        }),
      ),
    ]);
    const latestCommentByCardId = new Map(latestCommentEntries);

    const summarizeFull = (card: Card): SnapshotCardSummary => ({
      ...toPublicCard(card, visibleNoteIds, clock),
      isOverdue: isOverdue(card, now, tz),
      isDueSoon: isDueSoon(card, now, tz, 2),
      checklistCounts: summarizeChecklistCounts(card),
      linkCount: card.links.length,
      latestComment: latestCommentByCardId.get(card.id) ?? null,
    });

    projectedOpenCards = candidateOpenCards.map(summarizeFull);
    projectedDeferredCards = deferredForComments.map(summarizeFull);
  }

  const baseEnvelope = {
    generatedAt: now.toISOString(),
    timezone: tz,
    ownerUserId: auth.ownerUserId,
    users,
    counts: {
      todo: todoCards.length,
      doing: doingCards.length,
      blocked: blockedCards.length,
      done: doneCount,
      open: openCards.length,
      deferred: deferredSource.length,
      recurring: allCards.filter((card) => card.recurrence !== null).length,
    },
    tags,
    deferredCards: projectedDeferredCards,
  };

  if (!shouldPaginate) {
    return {
      ...baseEnvelope,
      cards: projectedOpenCards,
      compact,
      returned: projectedOpenCards.length,
      limit: null,
      nextCursor: null,
      hasMore: false,
      totalOpenCount: openCards.length,
    };
  }

  const baseOverheadBytes =
    Buffer.byteLength(
      JSON.stringify({
        ...baseEnvelope,
        cards: [],
        compact,
        returned: 0,
        limit: effectiveLimit ?? null,
        nextCursor: null,
        hasMore: false,
        totalOpenCount: openCards.length,
      }),
      'utf8',
    ) + 120;

  const page = paginateWindowByBytes(projectedOpenCards, {
    startIndex,
    totalCount: openCards.length,
    limit: effectiveLimit,
    maxBytes: deps.maxPageBytes,
    baseOverheadBytes,
  });

  return {
    ...baseEnvelope,
    cards: page.items,
    compact,
    returned: page.items.length,
    limit: effectiveLimit ?? null,
    nextCursor: page.nextCursor,
    hasMore: page.hasMore,
    totalOpenCount: page.totalCount,
  };
}
