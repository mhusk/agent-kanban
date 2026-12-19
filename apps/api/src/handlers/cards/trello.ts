import type { Firestore, Query, QuerySnapshot } from 'firebase-admin/firestore';
import type { Card } from '@agent-kanban/shared';
import { parseStoredCard } from '../../lib/visibility.js';
import { compareUpdatedDesc } from './sorting.js';

const TRELLO_SHORT_LINK_REGEX = /^https?:\/\/(?:www\.)?trello\.com\/c\/([A-Za-z0-9]+)(?:\/|$)/i;
const TRELLO_CARD_URL_PREFIXES = [
  'https://trello.com/c/',
  'https://www.trello.com/c/',
  'http://trello.com/c/',
  'http://www.trello.com/c/',
] as const;
const FIRESTORE_PREFIX_END = '\uf8ff';

export function extractTrelloShortLink(url: string | null | undefined): string | null {
  if (!url) {
    return null;
  }
  const match = TRELLO_SHORT_LINK_REGEX.exec(url.trim());
  return match?.[1] ?? null;
}

export function resolveNormalizedTrelloShortLink(
  trelloUrl: string | null | undefined,
  trelloShortLink: string | null | undefined,
): string | null {
  const fromShortLink = trelloShortLink?.trim();
  if (fromShortLink) {
    return extractTrelloShortLink(fromShortLink) ?? fromShortLink;
  }
  return extractTrelloShortLink(trelloUrl);
}

export function trelloCardUrlPrefixes(shortLink: string): string[] {
  return TRELLO_CARD_URL_PREFIXES.map((prefix) => `${prefix}${shortLink}`);
}

export function cardMatchesTrelloLookup(
  card: Card,
  query: { shortLink?: string; url?: string },
): boolean {
  const normalizedQueryUrl = query.url ? normalizeUrlForComparison(query.url) : null;
  const queryUrlShortLink = query.url ? extractTrelloShortLink(query.url) : null;
  const cardShortLink = card.trelloShortLink ?? extractTrelloShortLink(card.trelloUrl);
  const shortLinkMatches = query.shortLink !== undefined && cardShortLink === query.shortLink;

  let urlMatches = false;
  if (normalizedQueryUrl !== null && card.trelloUrl !== null) {
    const normalizedCardUrl = normalizeUrlForComparison(card.trelloUrl);
    urlMatches =
      normalizedCardUrl === normalizedQueryUrl ||
      (queryUrlShortLink !== null && cardShortLink === queryUrlShortLink);
  } else if (queryUrlShortLink !== null && cardShortLink === queryUrlShortLink) {
    urlMatches = true;
  }

  if (query.shortLink !== undefined && query.url !== undefined) {
    return shortLinkMatches && urlMatches;
  }
  return shortLinkMatches || urlMatches;
}

type CardQueryReader = (query: Query) => Promise<QuerySnapshot>;

/**
 * Finds cards for one Trello short link without reading every card.
 * Uses the stored `trelloShortLink` field and the usual trello.com URL
 * prefixes so older rows that only stored `trelloUrl` still match.
 */
export async function loadTrelloShortLinkCandidates(
  db: Firestore,
  shortLink: string,
  read: CardQueryReader,
): Promise<Card[]> {
  const queries = [
    db.collection('cards').where('trelloShortLink', '==', shortLink),
    ...trelloCardUrlPrefixes(shortLink).map((prefix) =>
      db
        .collection('cards')
        .where('trelloUrl', '>=', prefix)
        .where('trelloUrl', '<=', `${prefix}${FIRESTORE_PREFIX_END}`),
    ),
  ];
  const byId = new Map<string, Card>();
  for (const query of queries) {
    const snap = await read(query);
    for (const doc of snap.docs) {
      if (!byId.has(doc.id)) {
        byId.set(doc.id, parseStoredCard(doc.id, doc.data()));
      }
    }
  }
  return [...byId.values()];
}

export function normalizeUrlForComparison(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export function compareTrelloMatchPreference(a: Card, b: Card): number {
  if (a.archived !== b.archived) {
    return a.archived ? 1 : -1;
  }
  return compareUpdatedDesc(a, b);
}
