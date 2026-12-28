import type { Card } from '@agent-kanban/shared';
import type { CardSearchPage } from './api/cards.js';

export const MAX_SEARCH_PAGES = 50;

export function nextSearchPageParam(
  lastPage: CardSearchPage,
  allPages: readonly CardSearchPage[],
): string | undefined {
  if (!lastPage.hasMore || !lastPage.nextCursor || allPages.length >= MAX_SEARCH_PAGES) {
    return undefined;
  }
  const cursor = lastPage.nextCursor;
  for (let index = 0; index < allPages.length - 1; index += 1) {
    if (allPages[index]?.nextCursor === cursor) {
      return undefined;
    }
  }
  return cursor;
}

export function deduplicateCardsById(cards: readonly Card[]): Card[] {
  const seen = new Set<string>();
  const unique: Card[] = [];
  for (const card of cards) {
    if (seen.has(card.id)) {
      continue;
    }
    seen.add(card.id);
    unique.push(card);
  }
  return unique;
}

export function flattenSearchPages(pages: readonly CardSearchPage[] | undefined): Card[] {
  if (!pages || pages.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const cards: Card[] = [];
  for (const page of pages) {
    for (const card of page.cards) {
      if (seen.has(card.id)) {
        continue;
      }
      seen.add(card.id);
      cards.push(card);
    }
  }
  return cards;
}
