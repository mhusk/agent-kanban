import { z } from 'zod';
import { EntityIdSchema, type Card, type PublicCard } from '@agent-kanban/shared';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import { loadVisibleCard, parseStoredCard, visibleCardsQuery } from '../../lib/visibility.js';
import type { AuthContext } from '../../types/express.js';
import { dedupeStrings, type HandlerDeps } from './deps.js';
import { presentPublicCard } from './presenters.js';
import {
  cardMatchesTrelloLookup,
  compareTrelloMatchPreference,
  loadTrelloShortLinkCandidates,
  normalizeUrlForComparison,
  extractTrelloShortLink,
} from './trello.js';

const optionalNonEmptyString = z
  .string()
  .trim()
  .transform((v) => (v.length > 0 ? v : undefined))
  .optional();

const TrelloLookupQuerySchema = z
  .object({
    url: optionalNonEmptyString,
    shortLink: optionalNonEmptyString,
    trelloUrl: optionalNonEmptyString,
    trelloShortLink: optionalNonEmptyString,
  })
  .superRefine((val, ctx) => {
    if (
      val.url !== undefined &&
      val.trelloUrl !== undefined &&
      normalizeUrlForComparison(val.url) !== normalizeUrlForComparison(val.trelloUrl)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '"url" and "trelloUrl" cannot have different values',
        path: ['trelloUrl'],
      });
    }
    if (
      val.shortLink !== undefined &&
      val.trelloShortLink !== undefined &&
      val.shortLink !== val.trelloShortLink
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '"shortLink" and "trelloShortLink" cannot have different values',
        path: ['trelloShortLink'],
      });
    }
  })
  .transform((val) => ({
    url: val.url ?? val.trelloUrl,
    shortLink: val.shortLink ?? val.trelloShortLink,
  }));

export async function getCardByIdHandler(
  auth: AuthContext,
  rawCardId: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const db = deps.db ?? getDb();
  const clock = {
    now: (deps.now ?? (() => new Date()))(),
    timeZone: deps.householdTimezone ?? getConfig().householdTimezone,
  };

  const { card: visibleCard } = await loadVisibleCard(db, auth.ownerUserId, cardId);
  return {
    card: await presentPublicCard(db, auth.ownerUserId, visibleCard, clock),
  };
}

export async function getCardByTrelloHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const query = parseWithSchema(
    TrelloLookupQuerySchema,
    rawQuery ?? {},
    'Invalid Trello lookup parameters',
  );
  if (!query.url && !query.shortLink) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'One of "url", "trelloUrl", "shortLink", or "trelloShortLink" is required',
    );
  }

  const db = deps.db ?? getDb();
  const clock = {
    now: (deps.now ?? (() => new Date()))(),
    timeZone: deps.householdTimezone ?? getConfig().householdTimezone,
  };
  const lookupShortLinks = dedupeStrings(
    [query.shortLink, query.url ? extractTrelloShortLink(query.url) : null].filter(
      (link): link is string => typeof link === 'string' && link.length > 0,
    ),
  );

  let candidates: Card[];
  if (lookupShortLinks.length > 0) {
    const byId = new Map<string, Card>();
    for (const shortLink of lookupShortLinks) {
      const loaded = await loadTrelloShortLinkCandidates(db, shortLink, (cardQuery) =>
        cardQuery.get(),
      );
      for (const card of loaded) {
        byId.set(card.id, card);
      }
    }
    candidates = [...byId.values()];
  } else {
    const snap = await visibleCardsQuery(db, auth.ownerUserId).get();
    candidates = snap.docs.map((doc) => parseStoredCard(doc.id, doc.data()));
  }

  const matches = candidates.filter(
    (card) =>
      card.visibleToUserIds.includes(auth.ownerUserId) && cardMatchesTrelloLookup(card, query),
  );

  if (matches.length === 0) {
    throw new AppError(404, 'CARD_NOT_FOUND', 'Card not found');
  }

  matches.sort(compareTrelloMatchPreference);

  const matched = matches[0];
  if (!matched) {
    throw new AppError(404, 'CARD_NOT_FOUND', 'Card not found');
  }

  return { card: await presentPublicCard(db, auth.ownerUserId, matched, clock) };
}
