import {
  SearchCardsQuerySchema,
  buildNoteSearchExcerpt,
  matchesSearchQuery,
  tokenizeQuery,
  type PublicCard,
} from '@agent-kanban/shared';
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
import { parseStoredCard } from '../../lib/visibility.js';
import type { AuthContext } from '../../types/express.js';
import type { SearchCardsHandlerDeps } from './deps.js';
import { decodeScanCursor, pageBoundedScan } from './pagination.js';
import { presentPublicCards } from './presenters.js';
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
  const scan = await scanByUpdatedAt(db.collection('cards'), {
    ownerUserId: auth.ownerUserId,
    archived: query.archived,
    maxDocs: deps.maxDocsScanned,
    resumeId: decodedCursor?.resumeId,
  });
  const cards = scan.docs
    .map((doc) => parseStoredCard(doc.id, doc.data()))
    .filter((card) => card.visibleToUserIds.includes(auth.ownerUserId))
    .filter((card) => matchesSearchQuery(card.searchTokens, query.q));
  cards.sort(compareUpdatedDesc);

  const projected = await presentPublicCards(db, auth.ownerUserId, cards, clock);
  // REST omits a page budget and still receives every match when the scan fits.
  // MCP passes defaultLimit and maxPageBytes; those apply even then, or one
  // broad search returns every full card and exceeds the tool response cap.
  const shouldPage =
    query.cursor !== undefined ||
    deps.defaultLimit !== undefined ||
    deps.maxPageBytes !== undefined;
  if (scan.exhausted && !shouldPage) {
    return { cards: projected };
  }

  const itemByteBudget =
    deps.maxPageBytes !== undefined
      ? maxItemBytes(deps.maxPageBytes, CARD_SEARCH_PAGE_OVERHEAD_BYTES)
      : undefined;
  const hits =
    itemByteBudget === undefined
      ? projected
      : projected.map((card) => fitCardSearchHit(card, query.q, itemByteBudget));
  const page = pageBoundedScan(hits, {
    limit: deps.defaultLimit,
    cursor: query.cursor,
    maxBytes: deps.maxPageBytes,
    baseOverheadBytes: CARD_SEARCH_PAGE_OVERHEAD_BYTES,
    windowResumeId: decodedCursor?.resumeId,
    exhausted: scan.exhausted,
    resumeAfterId: scan.resumeAfterId,
  });
  return {
    cards: page.items,
    returned: page.items.length,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
  };
}
