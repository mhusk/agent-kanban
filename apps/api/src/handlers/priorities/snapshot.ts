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
import type {
  CollectionReference,
  DocumentSnapshot,
  Firestore,
  Query,
  QuerySnapshot,
} from 'firebase-admin/firestore';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import {
  WORST_CASE_PAGE_CURSOR,
  fitToByteBudget,
  jsonUtf8Bytes,
  maxItemBytes,
} from '../../lib/responseBudget.js';
import {
  CARD_PUBLIC_STORED_FIELDS,
  COMPACT_SNAPSHOT_CARD_FIELDS,
  SNAPSHOT_COMPACT_HYDRATION_FIELDS,
  SNAPSHOT_DONE_METADATA_FIELDS,
  SNAPSHOT_FULL_SCAN_CARD_FIELDS,
  selectQueryFields,
  visibleCardsQuery,
} from '../../lib/visibility.js';
import { visibleEntityIds } from '../../services/noteLinks.js';
import type { AuthContext } from '../../types/express.js';
import {
  compareTodoCardsByEffectivePriority,
  compareUpdatedDesc,
  encodeCardPageCursor,
  paginateWindowByBytes,
  parseStoredCard,
  resolveCursorStartIndex,
  toCompactCard,
  toPublicCard,
  type CompleteCardHandlerDeps,
} from '../cards.js';
import { aggregateTagSummaries, type TagSummaryCard } from '../tags.js';

export interface SnapshotCardSummary extends PublicCard {
  isOverdue: boolean;
  isDueSoon: boolean;
  checklistCounts: { checked: number; total: number };
  linkCount: number;
  latestComment: Comment | null;
}

export type SnapshotCardItem = (SnapshotCardSummary | CompactSnapshotCard) & {
  textTrimmed?: true;
};

/** Lower bound for a serialized full `SnapshotCardSummary` so budgeted full reads avoid wasted fan-out. */
const MIN_FULL_SNAPSHOT_CARD_BYTES = 700;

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
  cards: SnapshotCardItem[];
  deferredCards: SnapshotCardItem[];
  compact: boolean;
  returned: number;
  limit: number | null;
  nextCursor: string | null;
  hasMore: boolean;
  totalOpenCount: number;
  deferredTruncated?: true;
  tagsTruncated?: true;
  usersTruncated?: true;
}

interface BuildSnapshotInput {
  generatedAt: string;
  timezone: string;
  ownerUserId: string;
  users: User[];
  counts: WorkspaceSnapshotResult['counts'];
  tags: WorkspaceSnapshotTagSummary[];
  cards: SnapshotCardItem[];
  deferredCards: SnapshotCardItem[];
  compact: boolean;
  limit: number | null;
  nextCursor: string | null;
  hasMore: boolean;
  totalOpenCount: number;
  deferredTruncated: boolean;
  tagsTruncated: boolean;
  usersTruncated: boolean;
}

function buildSnapshotPayload(input: BuildSnapshotInput): WorkspaceSnapshotResult {
  return {
    generatedAt: input.generatedAt,
    timezone: input.timezone,
    ownerUserId: input.ownerUserId,
    users: input.users,
    counts: input.counts,
    tags: input.tags,
    cards: input.cards,
    deferredCards: input.deferredCards,
    compact: input.compact,
    returned: input.cards.length,
    limit: input.limit,
    nextCursor: input.nextCursor,
    hasMore: input.hasMore,
    totalOpenCount: input.totalOpenCount,
    ...(input.deferredTruncated ? { deferredTruncated: true as const } : {}),
    ...(input.tagsTruncated ? { tagsTruncated: true as const } : {}),
    ...(input.usersTruncated ? { usersTruncated: true as const } : {}),
  };
}

function largestPrefixFitting(count: number, fits: (prefixLen: number) => boolean): number {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return lo;
}

function trimSingleItemToFit(
  candidate: SnapshotCardItem,
  maxPageBytes: number,
  overheadBytes: number,
  measure: (item: SnapshotCardItem) => number,
): SnapshotCardItem {
  let budget = maxItemBytes(maxPageBytes, overheadBytes);
  let trimmed: SnapshotCardItem = fitToByteBudget(candidate, budget);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const actual = measure(trimmed);
    if (actual <= maxPageBytes) {
      return trimmed;
    }
    const nextBudget = budget - (actual - maxPageBytes);
    if (nextBudget <= 1 || nextBudget >= budget) {
      break;
    }
    budget = nextBudget;
    trimmed = fitToByteBudget(candidate, budget);
  }
  return trimmed;
}

const OPEN_CARD_STATUSES = ['todo', 'doing', 'blocked'] as const;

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

function summarizeRawChecklistCounts(rawChecklists: unknown): { checked: number; total: number } {
  if (!Array.isArray(rawChecklists)) {
    return { checked: 0, total: 0 };
  }
  let checked = 0;
  let total = 0;
  for (const chk of rawChecklists) {
    if (!chk || typeof chk !== 'object') {
      continue;
    }
    const items = (chk as { items?: unknown }).items;
    if (!Array.isArray(items)) {
      continue;
    }
    for (const item of items) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      total += 1;
      if ((item as { checked?: unknown }).checked === true) {
        checked += 1;
      }
    }
  }
  return { checked, total };
}

async function fetchCardDocsChunked(
  db: Firestore,
  cardsCol: CollectionReference,
  cardIds: readonly string[],
  fieldMask: readonly string[],
): Promise<DocumentSnapshot[]> {
  if (cardIds.length === 0) {
    return [];
  }
  const chunks: string[][] = [];
  for (let offset = 0; offset < cardIds.length; offset += 100) {
    chunks.push(cardIds.slice(offset, offset + 100));
  }
  const chunkSnaps = await Promise.all(
    chunks.map((slice) => {
      const refs = slice.map((id) => cardsCol.doc(id));
      return db.getAll(...refs, { fieldMask: [...fieldMask] });
    }),
  );
  return chunkSnaps.flat();
}

function extractDoneMetadata(
  snap: QuerySnapshot | null,
  now: Date,
): {
  doneTagCards: TagSummaryCard[];
  doneRecurringCount: number;
  doneDeferredCount: number;
} {
  if (snap === null) {
    return { doneTagCards: [], doneRecurringCount: 0, doneDeferredCount: 0 };
  }
  const doneTagCards: TagSummaryCard[] = [];
  let doneRecurringCount = 0;
  let doneDeferredCount = 0;
  for (const doc of snap.docs) {
    const raw = doc.data();
    const rawTags = Array.isArray(raw.tags)
      ? raw.tags.filter((tag): tag is string => typeof tag === 'string')
      : [];
    const updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : '';
    if (rawTags.length > 0) {
      doneTagCards.push({
        tags: rawTags,
        archived: false,
        status: 'done',
        updatedAt,
      });
    }
    if (raw.recurrence !== null && raw.recurrence !== undefined) {
      doneRecurringCount += 1;
    }
    const deferUntil = typeof raw.deferUntil === 'string' ? raw.deferUntil : null;
    if (deferUntil !== null && isCardDeferred({ deferUntil }, now)) {
      doneDeferredCount += 1;
    }
  }
  return { doneTagCards, doneRecurringCount, doneDeferredCount };
}

async function fetchLatestComments(
  db: Firestore,
  cards: readonly Card[],
): Promise<Map<string, Comment | null>> {
  const entries = await Promise.all(
    cards.map(async (card) => {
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
  );
  return new Map(entries);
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

  const cardsCol = db.collection('cards');
  const canUseTwoPhase =
    typeof (db as Partial<Firestore>).getAll === 'function' &&
    typeof (cardsCol as unknown as Partial<Query>).select === 'function';

  const openCardsQuery = selectQueryFields(
    visibleCardsQuery(db, auth.ownerUserId)
      .where('archived', '==', false)
      .where('status', 'in', [...OPEN_CARD_STATUSES]),
    compact
      ? COMPACT_SNAPSHOT_CARD_FIELDS
      : canUseTwoPhase
        ? SNAPSHOT_FULL_SCAN_CARD_FIELDS
        : CARD_PUBLIC_STORED_FIELDS,
  );

  const doneCardsBaseQuery = visibleCardsQuery(db, auth.ownerUserId)
    .where('archived', '==', false)
    .where('status', '==', 'done');
  const hasCountAggregation = typeof (doneCardsBaseQuery as Partial<Query>).count === 'function';

  const [cardsSnap, usersSnap, donePhase1] = await Promise.all([
    openCardsQuery.get(),
    db.collection('users').get(),
    hasCountAggregation
      ? doneCardsBaseQuery.count().get()
      : selectQueryFields(doneCardsBaseQuery, SNAPSHOT_DONE_METADATA_FIELDS).get(),
  ]);

  const doneTotalCount = hasCountAggregation
    ? (donePhase1 as { data: () => { count: number } }).data().count
    : (donePhase1 as QuerySnapshot).docs.length;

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
  const openSetCards = cardsSnap.docs.map((doc) => {
    const raw = doc.data();
    // Only skip comment subcollection reads when the stored field is explicitly 0,
    // not when a legacy card omits commentCount and Zod defaults it to 0.
    if (!compact && raw.commentCount === 0) {
      explicitZeroCommentIds.add(doc.id);
    }
    return parseStoredCard(doc.id, raw);
  });

  const deferredSource = openSetCards
    .filter((card) => isCardDeferred(card, now))
    .sort((a, b) => {
      const diff = Date.parse(a.deferUntil ?? '') - Date.parse(b.deferUntil ?? '');
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    });
  const deferredIds = new Set(deferredSource.map((card) => card.id));

  const todoCards = openSetCards
    .filter((card) => card.status === 'todo' && !deferredIds.has(card.id))
    .sort(compareTodoCardsByEffectivePriority(now, tz));
  const doingCards = openSetCards
    .filter((card) => card.status === 'doing' && !deferredIds.has(card.id))
    .sort(compareUpdatedDesc);
  const blockedCards = openSetCards
    .filter((card) => card.status === 'blocked' && !deferredIds.has(card.id))
    .sort(compareUpdatedDesc);

  const openCards = [...todoCards, ...doingCards, ...blockedCards];

  const effectiveLimit = query.limit ?? deps.defaultLimit;
  const maxPageBytes = deps.maxPageBytes;
  const shouldPaginate =
    effectiveLimit !== undefined || query.cursor !== undefined || maxPageBytes !== undefined;
  const includeDeferredItems = !shouldPaginate || query.cursor === undefined;

  const startIndex = shouldPaginate ? resolveCursorStartIndex(openCards, query.cursor) : 0;
  const candidateOpenCards =
    shouldPaginate && effectiveLimit !== undefined
      ? openCards.slice(startIndex, startIndex + effectiveLimit)
      : openCards.slice(startIndex);

  const maxFullBatch =
    maxPageBytes !== undefined && !compact
      ? Math.max(1, Math.ceil(maxPageBytes / MIN_FULL_SNAPSHOT_CARD_BYTES))
      : undefined;
  const openToProject =
    maxFullBatch !== undefined ? candidateOpenCards.slice(0, maxFullBatch) : candidateOpenCards;
  const deferredToProject = includeDeferredItems
    ? maxFullBatch !== undefined
      ? deferredSource.slice(0, maxFullBatch)
      : deferredSource
    : [];

  // Fetch narrow done metadata only when unarchived done cards exist, overlapping with phase-2 hydration.
  const doneMetaPromise: Promise<QuerySnapshot | null> = hasCountAggregation
    ? doneTotalCount > 0
      ? selectQueryFields(doneCardsBaseQuery, SNAPSHOT_DONE_METADATA_FIELDS).get()
      : Promise.resolve(null)
    : Promise.resolve(donePhase1 as QuerySnapshot);

  let projectedOpenCards: SnapshotCardItem[];
  let projectedDeferredCards: SnapshotCardItem[];
  let doneMetaSnap: QuerySnapshot | null;

  const summaryCards = [...openToProject, ...deferredToProject];

  if (compact) {
    if (canUseTwoPhase && summaryCards.length > 0) {
      const [hydratedSnaps, resolvedDoneSnap] = await Promise.all([
        fetchCardDocsChunked(
          db,
          cardsCol,
          summaryCards.map((card) => card.id),
          SNAPSHOT_COMPACT_HYDRATION_FIELDS,
        ),
        doneMetaPromise,
      ]);
      doneMetaSnap = resolvedDoneSnap;

      const hydratedSummaryById = new Map<
        string,
        { checklistCounts: { checked: number; total: number }; linkCount: number }
      >();
      for (const snap of hydratedSnaps) {
        if (!snap.exists) {
          continue;
        }
        const raw = snap.data() ?? {};
        const visibleTo = raw.visibleToUserIds;
        if (!Array.isArray(visibleTo) || !visibleTo.includes(auth.ownerUserId)) {
          continue;
        }
        hydratedSummaryById.set(snap.id, {
          checklistCounts: summarizeRawChecklistCounts(raw.checklists),
          linkCount: Array.isArray(raw.links) ? raw.links.length : 0,
        });
      }

      const toHydratedCompactSummary = (card: Card): CompactSnapshotCard | null => {
        const meta = hydratedSummaryById.get(card.id);
        if (meta === undefined) {
          return null;
        }
        return {
          ...toCompactCard(card, clock),
          isOverdue: isOverdue(card, now, tz),
          isDueSoon: isDueSoon(card, now, tz, 2),
          checklistCounts: meta.checklistCounts,
          linkCount: meta.linkCount,
        };
      };
      projectedOpenCards = openToProject
        .map(toHydratedCompactSummary)
        .filter((item): item is CompactSnapshotCard => item !== null);
      projectedDeferredCards = deferredToProject
        .map(toHydratedCompactSummary)
        .filter((item): item is CompactSnapshotCard => item !== null);
    } else {
      doneMetaSnap = await doneMetaPromise;
      const toCompactSummary = (card: Card): CompactSnapshotCard => ({
        ...toCompactCard(card, clock),
        isOverdue: isOverdue(card, now, tz),
        isDueSoon: isDueSoon(card, now, tz, 2),
        checklistCounts: summarizeChecklistCounts(card),
        linkCount: card.links.length,
      });
      projectedOpenCards = openToProject.map(toCompactSummary);
      projectedDeferredCards = deferredToProject.map(toCompactSummary);
    }
  } else if (canUseTwoPhase && summaryCards.length > 0) {
    const queriedNoteIds = new Set<string>();
    for (const card of summaryCards) {
      for (const noteId of card.linkedNoteIds) {
        queriedNoteIds.add(noteId);
      }
    }
    const cardsNeedingComments = summaryCards.filter(
      (card) => !explicitZeroCommentIds.has(card.id),
    );

    const [hydratedSnaps, visibleNoteIds, latestCommentByCardId, resolvedDoneSnap] =
      await Promise.all([
        fetchCardDocsChunked(
          db,
          cardsCol,
          summaryCards.map((card) => card.id),
          CARD_PUBLIC_STORED_FIELDS,
        ),
        visibleEntityIds(db, auth.ownerUserId, 'notes', [...queriedNoteIds]),
        fetchLatestComments(db, cardsNeedingComments),
        doneMetaPromise,
      ]);
    doneMetaSnap = resolvedDoneSnap;

    const hydratedById = new Map<string, Card>();
    const missingNoteIds: string[] = [];
    const seenMissingNoteIds = new Set<string>();
    for (const snap of hydratedSnaps) {
      if (!snap.exists) {
        continue;
      }
      const card = parseStoredCard(snap.id, snap.data() ?? {});
      if (!card.visibleToUserIds.includes(auth.ownerUserId)) {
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

    if (missingNoteIds.length > 0) {
      const extraVisible = await visibleEntityIds(db, auth.ownerUserId, 'notes', missingNoteIds);
      for (const noteId of extraVisible) {
        visibleNoteIds.add(noteId);
      }
    }

    const summarizeFull = (card: Card): SnapshotCardSummary | null => {
      const hydrated = hydratedById.get(card.id);
      if (hydrated === undefined) {
        return null;
      }
      return {
        ...toPublicCard(hydrated, visibleNoteIds, clock),
        isOverdue: isOverdue(hydrated, now, tz),
        isDueSoon: isDueSoon(hydrated, now, tz, 2),
        checklistCounts: summarizeChecklistCounts(hydrated),
        linkCount: hydrated.links.length,
        latestComment: latestCommentByCardId.get(hydrated.id) ?? null,
      };
    };

    projectedOpenCards = openToProject
      .map(summarizeFull)
      .filter((item): item is SnapshotCardSummary => item !== null);
    projectedDeferredCards = deferredToProject
      .map(summarizeFull)
      .filter((item): item is SnapshotCardSummary => item !== null);
  } else {
    const cardsNeedingComments = summaryCards.filter(
      (card) => !explicitZeroCommentIds.has(card.id),
    );

    const [visibleNoteIds, latestCommentByCardId, resolvedDoneSnap] = await Promise.all([
      visibleEntityIds(
        db,
        auth.ownerUserId,
        'notes',
        summaryCards.flatMap((card) => card.linkedNoteIds),
      ),
      fetchLatestComments(db, cardsNeedingComments),
      doneMetaPromise,
    ]);
    doneMetaSnap = resolvedDoneSnap;

    const summarizeFull = (card: Card): SnapshotCardSummary => ({
      ...toPublicCard(card, visibleNoteIds, clock),
      isOverdue: isOverdue(card, now, tz),
      isDueSoon: isDueSoon(card, now, tz, 2),
      checklistCounts: summarizeChecklistCounts(card),
      linkCount: card.links.length,
      latestComment: latestCommentByCardId.get(card.id) ?? null,
    });

    projectedOpenCards = openToProject.map(summarizeFull);
    projectedDeferredCards = deferredToProject.map(summarizeFull);
  }

  const { doneTagCards, doneRecurringCount, doneDeferredCount } = extractDoneMetadata(
    doneMetaSnap,
    now,
  );
  const doneCount = Math.max(0, doneTotalCount - doneDeferredCount);
  const tags = aggregateTagSummaries([...openSetCards, ...doneTagCards]).map((summary) => ({
    tag: summary.tag,
    openCount: summary.openCount,
  }));

  const droppedOpenCount = openToProject.length - projectedOpenCards.length;
  const totalOpenCount = openCards.length - droppedOpenCount;
  const generatedAt = now.toISOString();
  const counts = {
    todo: todoCards.length,
    doing: doingCards.length,
    blocked: blockedCards.length,
    done: doneCount,
    open: totalOpenCount,
    deferred: deferredSource.length,
    recurring: openSetCards.filter((card) => card.recurrence !== null).length + doneRecurringCount,
  };

  if (!shouldPaginate) {
    return {
      generatedAt,
      timezone: tz,
      ownerUserId: auth.ownerUserId,
      users,
      counts,
      tags,
      cards: projectedOpenCards,
      deferredCards: projectedDeferredCards,
      compact,
      returned: projectedOpenCards.length,
      limit: null,
      nextCursor: null,
      hasMore: false,
      totalOpenCount,
    };
  }

  if (maxPageBytes === undefined) {
    const baseEnvelope = {
      generatedAt,
      timezone: tz,
      ownerUserId: auth.ownerUserId,
      users,
      counts,
      tags,
      deferredCards: projectedDeferredCards,
    };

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
          totalOpenCount,
        }),
        'utf8',
      ) + 120;

    const page = paginateWindowByBytes(projectedOpenCards, {
      startIndex,
      totalCount: totalOpenCount,
      limit: effectiveLimit,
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

  const limitValue = effectiveLimit ?? null;
  const hasAnyItems = projectedOpenCards.length > 0 || projectedDeferredCards.length > 0;
  const maxEnvelopeBytes = hasAnyItems ? Math.floor(maxPageBytes * 0.4) : maxPageBytes;

  const measureEnvelope = (
    envTags: WorkspaceSnapshotTagSummary[],
    envTagsTruncated: boolean,
    envUsers: User[],
    envUsersTruncated: boolean,
  ): number =>
    jsonUtf8Bytes(
      buildSnapshotPayload({
        generatedAt,
        timezone: tz,
        ownerUserId: auth.ownerUserId,
        users: envUsers,
        counts,
        tags: envTags,
        cards: [],
        deferredCards: [],
        compact,
        limit: limitValue,
        nextCursor: WORST_CASE_PAGE_CURSOR,
        hasMore: true,
        totalOpenCount,
        deferredTruncated: includeDeferredItems && deferredSource.length > 0,
        tagsTruncated: envTagsTruncated,
        usersTruncated: envUsersTruncated,
      }),
    );

  let budgetedTags = tags;
  let tagsTruncated = false;
  let budgetedUsers = users;
  let usersTruncated = false;

  if (measureEnvelope(budgetedTags, false, budgetedUsers, false) > maxEnvelopeBytes) {
    const tagCount = largestPrefixFitting(
      tags.length,
      (prefixLen) =>
        measureEnvelope(tags.slice(0, prefixLen), prefixLen < tags.length, budgetedUsers, false) <=
        maxEnvelopeBytes,
    );
    budgetedTags = tags.slice(0, tagCount);
    tagsTruncated = budgetedTags.length < tags.length;

    if (
      budgetedUsers.length > 0 &&
      measureEnvelope(budgetedTags, tagsTruncated, budgetedUsers, false) > maxEnvelopeBytes
    ) {
      const callerFirst = [
        ...users.filter((user) => user.id === auth.ownerUserId),
        ...users.filter((user) => user.id !== auth.ownerUserId),
      ];
      const userCount = largestPrefixFitting(
        callerFirst.length,
        (prefixLen) =>
          measureEnvelope(
            budgetedTags,
            tagsTruncated,
            callerFirst.slice(0, prefixLen),
            prefixLen < callerFirst.length,
          ) <= maxEnvelopeBytes,
      );
      budgetedUsers = callerFirst.slice(0, userCount);
      usersTruncated = budgetedUsers.length < users.length;
    }
  }

  const cursorAndHasMore = (
    chosenCards: readonly SnapshotCardItem[],
  ): { hasMore: boolean; nextCursor: string | null } => {
    const hasMore = startIndex + chosenCards.length < totalOpenCount;
    const lastCard = chosenCards[chosenCards.length - 1];
    return {
      hasMore,
      nextCursor:
        hasMore && lastCard
          ? encodeCardPageCursor(lastCard.id, startIndex + chosenCards.length - 1)
          : null,
    };
  };

  const makePayload = (
    chosenCards: SnapshotCardItem[],
    chosenDeferred: SnapshotCardItem[],
    opts?: { worstCaseCursor?: boolean },
  ): WorkspaceSnapshotResult => {
    const cursorMeta = opts?.worstCaseCursor
      ? { hasMore: true, nextCursor: WORST_CASE_PAGE_CURSOR }
      : cursorAndHasMore(chosenCards);
    return buildSnapshotPayload({
      generatedAt,
      timezone: tz,
      ownerUserId: auth.ownerUserId,
      users: budgetedUsers,
      counts,
      tags: budgetedTags,
      cards: chosenCards,
      deferredCards: chosenDeferred,
      compact,
      limit: limitValue,
      nextCursor: cursorMeta.nextCursor,
      hasMore: cursorMeta.hasMore,
      totalOpenCount,
      deferredTruncated: includeDeferredItems && chosenDeferred.length < deferredSource.length,
      tagsTruncated,
      usersTruncated,
    });
  };

  const measurePageBytes = (
    chosenCards: SnapshotCardItem[],
    chosenDeferred: SnapshotCardItem[],
    opts?: { worstCaseCursor?: boolean },
  ): number => jsonUtf8Bytes(makePayload(chosenCards, chosenDeferred, opts));

  const emptyBytes = measurePageBytes([], [], {
    worstCaseCursor: projectedOpenCards.length > 0,
  });
  const availableCardBytes = Math.max(0, maxPageBytes - emptyBytes);

  const chosenCards: SnapshotCardItem[] = [];
  const chosenDeferred: SnapshotCardItem[] = [];
  let nextDeferredIndex = 0;

  // Pass 1: reserve a slice of page 1 for soonest-waking deferred cards when open cards also exist.
  if (includeDeferredItems && projectedDeferredCards.length > 0 && projectedOpenCards.length > 0) {
    const deferredReserveCeiling = emptyBytes + Math.floor(availableCardBytes * 0.25);
    while (nextDeferredIndex < projectedDeferredCards.length) {
      const candidate = projectedDeferredCards[nextDeferredIndex]!;
      if (
        measurePageBytes([], [...chosenDeferred, candidate], { worstCaseCursor: true }) >
        deferredReserveCeiling
      ) {
        break;
      }
      chosenDeferred.push(candidate);
      nextDeferredIndex += 1;
    }
  }

  // Pass 2: pack open cards up to effective limit and maxPageBytes.
  const openLimit = effectiveLimit ?? projectedOpenCards.length;
  for (let i = 0; i < projectedOpenCards.length && chosenCards.length < openLimit; i += 1) {
    const candidate = projectedOpenCards[i]!;
    if (measurePageBytes([...chosenCards, candidate], chosenDeferred) <= maxPageBytes) {
      chosenCards.push(candidate);
      continue;
    }
    if (chosenCards.length > 0) {
      break;
    }

    // First open card did not fit: release reserved deferred slice and retry as-is.
    if (chosenDeferred.length > 0) {
      chosenDeferred.length = 0;
      nextDeferredIndex = 0;
      if (measurePageBytes([candidate], []) <= maxPageBytes) {
        chosenCards.push(candidate);
        continue;
      }
    }

    const singleCardOverhead = measurePageBytes([], [], {
      worstCaseCursor: totalOpenCount > startIndex + 1,
    });
    const trimmed = trimSingleItemToFit(candidate, maxPageBytes, singleCardOverhead, (item) =>
      measurePageBytes([item], []),
    );
    const trimmedBytes = measurePageBytes([trimmed], []);
    if (trimmedBytes > maxPageBytes) {
      throw new AppError(
        413,
        'RESPONSE_TOO_LARGE',
        'Single item exceeds maximum safe tool response size; request compact view or fetch specific fields.',
        { sizeBytes: trimmedBytes, maxBytes: maxPageBytes },
      );
    }
    chosenCards.push(trimmed);
    break;
  }

  // Pass 3: fill leftover byte budget on page 1 with remaining deferred cards.
  if (includeDeferredItems && nextDeferredIndex < projectedDeferredCards.length) {
    while (nextDeferredIndex < projectedDeferredCards.length) {
      const candidate = projectedDeferredCards[nextDeferredIndex]!;
      if (measurePageBytes(chosenCards, [...chosenDeferred, candidate]) <= maxPageBytes) {
        chosenDeferred.push(candidate);
        nextDeferredIndex += 1;
        continue;
      }
      if (chosenCards.length === 0 && chosenDeferred.length === 0) {
        const singleDeferredOverhead = measurePageBytes([], []);
        const trimmed = trimSingleItemToFit(
          candidate,
          maxPageBytes,
          singleDeferredOverhead,
          (item) => measurePageBytes([], [item]),
        );
        if (measurePageBytes([], [trimmed]) <= maxPageBytes) {
          chosenDeferred.push(trimmed);
          nextDeferredIndex += 1;
        }
      }
      break;
    }
  }

  return makePayload(chosenCards, chosenDeferred);
}
