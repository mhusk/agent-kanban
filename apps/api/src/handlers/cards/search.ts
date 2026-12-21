import {
  SearchCardsQuerySchema,
  buildNoteSearchExcerpt,
  tokenizeQuery,
  type Card,
  type PublicCard,
} from '@agent-kanban/shared';
import type { CollectionReference, Firestore, Query } from 'firebase-admin/firestore';
import { getConfig } from '../../config.js';
import { scanByUpdatedAt } from '../../lib/boundedScan.js';
import { parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import {
  WORST_CASE_PAGE_CURSOR,
  fitToByteBudget,
  jsonUtf8Bytes,
  maxItemBytes,
  responseEnvelopeOverhead,
} from '../../lib/responseBudget.js';
import {
  CARD_PUBLIC_STORED_FIELDS,
  SEARCH_SCAN_CARD_FIELDS,
  parseStoredCard,
} from '../../lib/visibility.js';
import { visibleEntityIds } from '../../services/noteLinks.js';
import type { AuthContext } from '../../types/express.js';
import type { SearchCardsHandlerDeps } from './deps.js';
import {
  decodeScanCursor,
  finalizeBoundedScanPage,
  paginateWindowByBytes,
  resolveBoundedScanWindow,
} from './pagination.js';
import { presentPublicCards, toPublicCard } from './presenters.js';
import { compareUpdatedDesc, type CardReadClock } from './sorting.js';

export type CardSearchHit = PublicCard & { textTrimmed?: true };

export {
  fitToByteBudget,
  jsonUtf8Bytes,
  maxItemBytes,
  responseEnvelopeOverhead,
  WORST_CASE_PAGE_CURSOR,
};

export const CARD_SEARCH_PAGE_OVERHEAD_BYTES = responseEnvelopeOverhead(
  {
    cards: [],
    returned: 200,
    hasMore: true,
    nextCursor: WORST_CASE_PAGE_CURSOR,
  },
  'cards',
);

const SEARCH_HIT_EXCERPT_CHARS = 200;

interface SearchScanEntry {
  id: string;
  updatedAt: string;
  createdAt: string;
  linkedNoteIds: string[];
  rawData: Record<string, unknown>;
}

function rawDocMatchesSearch(
  rawData: Record<string, unknown>,
  ownerUserId: string,
  queryTokens: readonly string[],
): boolean {
  const visibleTo = rawData.visibleToUserIds;
  if (!Array.isArray(visibleTo) || !visibleTo.includes(ownerUserId)) {
    return false;
  }
  const rawTokens = rawData.searchTokens;
  if (!Array.isArray(rawTokens) || rawTokens.length === 0) {
    return false;
  }
  if (queryTokens.length <= 3) {
    return queryTokens.every((token) => rawTokens.includes(token));
  }
  const tokenSet = new Set<string>();
  for (const token of rawTokens) {
    if (typeof token === 'string') {
      tokenSet.add(token);
    }
  }
  return queryTokens.every((token) => tokenSet.has(token));
}

function compareRawUpdatedDesc(a: SearchScanEntry, b: SearchScanEntry): number {
  const updatedDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (updatedDiff !== 0 && !Number.isNaN(updatedDiff)) {
    return updatedDiff;
  }
  const createdDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (createdDiff !== 0 && !Number.isNaN(createdDiff)) {
    return createdDiff;
  }
  return a.id.localeCompare(b.id);
}

async function fetchCandidateCardsAndNoteVisibility(
  db: Firestore,
  cardsCol: CollectionReference,
  ownerUserId: string,
  candidates: readonly SearchScanEntry[],
): Promise<{ cards: Card[]; visibleNoteIds: Set<string> }> {
  const queriedNoteIds = new Set<string>();
  for (const entry of candidates) {
    for (const noteId of entry.linkedNoteIds) {
      queriedNoteIds.add(noteId);
    }
  }

  const chunks: SearchScanEntry[][] = [];
  for (let offset = 0; offset < candidates.length; offset += 100) {
    chunks.push(candidates.slice(offset, offset + 100));
  }

  const [chunkSnaps, visibleNoteIds] = await Promise.all([
    Promise.all(
      chunks.map((slice) => {
        const refs = slice.map((entry) => cardsCol.doc(entry.id));
        return db.getAll(...refs, { fieldMask: [...CARD_PUBLIC_STORED_FIELDS] });
      }),
    ),
    visibleEntityIds(db, ownerUserId, 'notes', [...queriedNoteIds]),
  ]);

  const cards: Card[] = [];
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
      cards.push(card);
      for (const noteId of card.linkedNoteIds) {
        if (!queriedNoteIds.has(noteId) && !seenMissingNoteIds.has(noteId)) {
          seenMissingNoteIds.add(noteId);
          missingNoteIds.push(noteId);
        }
      }
    }
  }

  // Handle the rare concurrent edit where a candidate gained a linked note between phase 1 and 2.
  if (missingNoteIds.length > 0) {
    const extraVisible = await visibleEntityIds(db, ownerUserId, 'notes', missingNoteIds);
    for (const noteId of extraVisible) {
      visibleNoteIds.add(noteId);
    }
  }

  cards.sort(compareUpdatedDesc);
  return { cards, visibleNoteIds };
}

function cardSearchSourceText(card: PublicCard): string {
  const parts: string[] = [];
  if (card.description.length > 0) {
    parts.push(card.description);
  }
  for (const checklist of card.checklists) {
    parts.push(checklist.title);
    for (const item of checklist.items) {
      parts.push(item.text);
    }
  }
  return parts.join('\n');
}

function trimmedCardHit(
  card: PublicCard,
  description: string,
  overrides: Partial<PublicCard> = {},
): CardSearchHit {
  return {
    ...card,
    ...overrides,
    description,
    textTrimmed: true,
  };
}

function halveUntilFit<T>(
  values: readonly T[],
  apply: (next: T[]) => CardSearchHit,
  maxItemBytes: number,
): CardSearchHit {
  let next = [...values];
  let hit = apply(next);
  while (next.length > 0 && jsonUtf8Bytes(hit) > maxItemBytes) {
    next = next.slice(0, Math.floor(next.length / 2));
    hit = apply(next);
  }
  return hit;
}

/**
 * Returns the card unchanged when it fits. Otherwise shortens long text and
 * sets `textTrimmed` so the caller can load the full card with `get_card`.
 */
export function fitCardSearchHit(
  card: PublicCard,
  query: string,
  maxItemBytes: number,
): CardSearchHit {
  if (jsonUtf8Bytes(card) <= maxItemBytes) {
    return card;
  }

  let hit = trimmedCardHit(
    card,
    buildNoteSearchExcerpt(card.description, query, SEARCH_HIT_EXCERPT_CHARS),
  );
  if (jsonUtf8Bytes(hit) <= maxItemBytes) {
    return hit;
  }

  hit = trimmedCardHit(
    card,
    buildNoteSearchExcerpt(cardSearchSourceText(card), query, SEARCH_HIT_EXCERPT_CHARS),
    { checklists: [] },
  );
  hit = halveUntilFit(hit.links, (links) => ({ ...hit, links }), maxItemBytes);
  hit = halveUntilFit(hit.shipments, (shipments) => ({ ...hit, shipments }), maxItemBytes);
  hit = halveUntilFit(hit.tags, (tags) => ({ ...hit, tags }), maxItemBytes);
  hit = halveUntilFit(
    hit.assignedUserIds,
    (assignedUserIds) => ({ ...hit, assignedUserIds }),
    maxItemBytes,
  );
  hit = halveUntilFit(hit.awareUserIds, (awareUserIds) => ({ ...hit, awareUserIds }), maxItemBytes);
  hit = halveUntilFit(
    hit.visibleToUserIds,
    (visibleToUserIds) => ({ ...hit, visibleToUserIds }),
    maxItemBytes,
  );
  hit = halveUntilFit(
    hit.linkedNoteIds,
    (linkedNoteIds) => ({ ...hit, linkedNoteIds }),
    maxItemBytes,
  );
  if (jsonUtf8Bytes(hit) <= maxItemBytes) {
    return hit;
  }

  let description = hit.description;
  let title = hit.title;
  let priorityReason = hit.priorityReason;
  while (jsonUtf8Bytes(hit) > maxItemBytes) {
    if (description.length > 0) {
      description = description.slice(0, Math.floor(description.length / 2));
    } else if (priorityReason !== null && priorityReason.length > 0) {
      priorityReason = priorityReason.slice(0, Math.floor(priorityReason.length / 2));
    } else if (title.length > 1) {
      title = title.slice(0, Math.max(1, Math.floor(title.length / 2)));
    } else {
      break;
    }
    hit = { ...hit, description, title, priorityReason };
  }
  if (jsonUtf8Bytes(hit) > maxItemBytes) {
    return fitToByteBudget(hit, maxItemBytes);
  }
  return hit;
}

export async function searchCardsHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: SearchCardsHandlerDeps = {},
): Promise<{
  cards: CardSearchHit[];
  returned?: number;
  hasMore?: boolean;
  nextCursor?: string | null;
}> {
  const query = parseWithSchema(SearchCardsQuerySchema, rawQuery ?? {}, 'Invalid search query');
  const queryTokens = tokenizeQuery(query.q);
  if (queryTokens.length === 0) {
    return { cards: [] };
  }

  const db = deps.db ?? getDb();
  const clock: CardReadClock = {
    now: (deps.now ?? (() => new Date()))(),
    timeZone: deps.householdTimezone ?? getConfig().householdTimezone,
  };
  const decodedCursor = query.cursor !== undefined ? decodeScanCursor(query.cursor) : undefined;
  const cardsCol = db.collection('cards');
  const canUseTwoPhase =
    typeof (db as Partial<Firestore>).getAll === 'function' &&
    typeof (cardsCol as unknown as Partial<Query>).select === 'function';

  const scan = await scanByUpdatedAt(cardsCol, {
    ownerUserId: auth.ownerUserId,
    archived: query.archived,
    maxDocs: deps.maxDocsScanned,
    resumeId: decodedCursor?.resumeId,
    ...(canUseTwoPhase ? { selectFields: SEARCH_SCAN_CARD_FIELDS } : {}),
  });

  const matchedEntries: SearchScanEntry[] = [];
  for (const doc of scan.docs) {
    const rawData = doc.data();
    if (!rawDocMatchesSearch(rawData, auth.ownerUserId, queryTokens)) {
      continue;
    }
    matchedEntries.push({
      id: doc.id,
      updatedAt: typeof rawData.updatedAt === 'string' ? rawData.updatedAt : '',
      createdAt: typeof rawData.createdAt === 'string' ? rawData.createdAt : '',
      linkedNoteIds: Array.isArray(rawData.linkedNoteIds)
        ? rawData.linkedNoteIds.filter((id): id is string => typeof id === 'string')
        : [],
      rawData,
    });
  }
  matchedEntries.sort(compareRawUpdatedDesc);

  // REST omits a page budget and still receives every match when the scan fits.
  // MCP passes defaultLimit and maxPageBytes; those apply even then, or one
  // broad search returns every full card and exceeds the tool response cap.
  const shouldPage =
    query.cursor !== undefined ||
    deps.defaultLimit !== undefined ||
    deps.maxPageBytes !== undefined;

  const window = shouldPage
    ? resolveBoundedScanWindow(matchedEntries, {
        cursor: query.cursor,
        windowResumeId: decodedCursor?.resumeId,
        limit: deps.defaultLimit,
      })
    : { startIndex: 0, candidates: matchedEntries, decoded: decodedCursor };

  let projected: PublicCard[];
  if (window.candidates.length === 0) {
    projected = [];
  } else if (canUseTwoPhase) {
    const { cards, visibleNoteIds } = await fetchCandidateCardsAndNoteVisibility(
      db,
      cardsCol,
      auth.ownerUserId,
      window.candidates,
    );
    projected = cards.map((card) => toPublicCard(card, visibleNoteIds, clock));
  } else {
    const parsedCandidates = window.candidates
      .map((entry) => parseStoredCard(entry.id, entry.rawData))
      .filter((card) => card.visibleToUserIds.includes(auth.ownerUserId));
    parsedCandidates.sort(compareUpdatedDesc);
    projected = await presentPublicCards(db, auth.ownerUserId, parsedCandidates, clock);
  }

  if (scan.exhausted && !shouldPage) {
    return { cards: projected };
  }

  const droppedCount = window.candidates.length - projected.length;
  const itemByteBudget =
    deps.maxPageBytes !== undefined
      ? maxItemBytes(deps.maxPageBytes, CARD_SEARCH_PAGE_OVERHEAD_BYTES)
      : undefined;
  const page = paginateWindowByBytes(projected, {
    startIndex: window.startIndex,
    totalCount: matchedEntries.length - droppedCount,
    limit: deps.defaultLimit,
    maxBytes: deps.maxPageBytes,
    baseOverheadBytes: CARD_SEARCH_PAGE_OVERHEAD_BYTES,
    mapItem:
      itemByteBudget === undefined
        ? undefined
        : (card) => fitCardSearchHit(card, query.q, itemByteBudget),
  });
  const finalized = finalizeBoundedScanPage(page, {
    decoded: window.decoded,
    windowResumeId: decodedCursor?.resumeId,
    exhausted: scan.exhausted,
    resumeAfterId: scan.resumeAfterId,
  });
  return {
    cards: finalized.items,
    returned: finalized.items.length,
    hasMore: finalized.hasMore,
    nextCursor: finalized.nextCursor,
  };
}
