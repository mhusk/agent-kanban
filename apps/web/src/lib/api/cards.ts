import {
  CardSchema,
  type BulkCardUpdate,
  type BulkCompleteCards,
  type Card,
  type CardStatus,
  type CreateCardInput,
  type UpdateCardInput,
} from '@agent-kanban/shared';
import { ApiError, apiRequest, type AccessTokenProvider } from './client.js';

export interface CardListFilters {
  status?: string;
  tag?: string;
  assignedTo?: string;
  awareOf?: string;
  archived?: 'true' | 'false' | 'all';
  sort?: 'priority' | 'updated';
  includeDeferred?: 'true' | 'false';
  hasRecurrence?: 'true' | 'false';
  limit?: number;
  cursor?: string;
}

export interface CardListPage {
  cards: Card[];
  hasMore: boolean;
  nextCursor: string | null;
}

export async function fetchCardsPage(
  getAccessToken: AccessTokenProvider,
  filters: CardListFilters = {},
  signal?: AbortSignal,
): Promise<CardListPage> {
  const params = new URLSearchParams();
  if (filters.status !== undefined) {
    params.set('status', filters.status);
  }
  if (filters.tag !== undefined) {
    params.set('tag', filters.tag);
  }
  if (filters.assignedTo !== undefined) {
    params.set('assignedTo', filters.assignedTo);
  }
  if (filters.awareOf !== undefined) {
    params.set('awareOf', filters.awareOf);
  }
  if (filters.archived !== undefined) {
    params.set('archived', filters.archived);
  }
  if (filters.sort !== undefined) {
    params.set('sort', filters.sort);
  }
  if (filters.includeDeferred !== undefined) {
    params.set('includeDeferred', filters.includeDeferred);
  }
  if (filters.hasRecurrence !== undefined) {
    params.set('hasRecurrence', filters.hasRecurrence);
  }
  if (filters.limit !== undefined) {
    params.set('limit', String(filters.limit));
  }
  if (filters.cursor !== undefined && filters.cursor.length > 0) {
    params.set('cursor', filters.cursor);
  }
  const qs = params.toString();
  const path = qs.length > 0 ? `/api/cards?${qs}` : '/api/cards';
  const data = await apiRequest<{
    cards: unknown;
    hasMore?: boolean;
    nextCursor?: string | null;
  }>(path, {
    getAccessToken,
    signal,
  });
  const nextCursor =
    data.hasMore === true && typeof data.nextCursor === 'string' && data.nextCursor.length > 0
      ? data.nextCursor
      : null;
  return {
    cards: CardSchema.array().parse(data.cards),
    hasMore: nextCursor !== null,
    nextCursor,
  };
}

export async function fetchCards(
  getAccessToken: AccessTokenProvider,
  filters: CardListFilters = {},
  signal?: AbortSignal,
): Promise<Card[]> {
  const page = await fetchCardsPage(getAccessToken, filters, signal);
  return page.cards;
}

export interface CardSearchPage {
  cards: Card[];
  hasMore: boolean;
  nextCursor: string | null;
}

export interface SearchCardsPageOptions {
  archived?: 'true' | 'false' | 'all';
  cursor?: string;
  signal?: AbortSignal;
}

export async function searchCardsPage(
  getAccessToken: AccessTokenProvider,
  q: string,
  options: SearchCardsPageOptions = {},
): Promise<CardSearchPage> {
  const { archived = 'false', cursor, signal } = options;
  const params = new URLSearchParams({ q, archived });
  if (cursor !== undefined && cursor.length > 0) {
    params.set('cursor', cursor);
  }
  const data = await apiRequest<{
    cards: unknown;
    hasMore?: boolean;
    nextCursor?: string | null;
  }>(`/api/cards/search?${params.toString()}`, {
    getAccessToken,
    signal,
  });
  const nextCursor =
    data.hasMore === true && typeof data.nextCursor === 'string' && data.nextCursor.length > 0
      ? data.nextCursor
      : null;
  return {
    cards: CardSchema.array().parse(data.cards),
    hasMore: nextCursor !== null,
    nextCursor,
  };
}

export async function fetchCard(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  signal?: AbortSignal,
): Promise<Card> {
  const data = await apiRequest<{ card: unknown }>(`/api/cards/${encodeURIComponent(cardId)}`, {
    getAccessToken,
    signal,
  });
  return CardSchema.parse(data.card);
}

export async function createCard(
  getAccessToken: AccessTokenProvider,
  payload: Partial<CreateCardInput> & { title: string },
  idempotencyKey?: string,
): Promise<Card> {
  const data = await apiRequest<{ card: unknown }>('/api/cards', {
    method: 'POST',
    body: payload,
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
    getAccessToken,
  });
  return CardSchema.parse(data.card);
}

export async function updateCard(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  payload: UpdateCardInput,
): Promise<Card> {
  const data = await apiRequest<{ card: unknown }>(`/api/cards/${encodeURIComponent(cardId)}`, {
    method: 'PATCH',
    body: payload,
    getAccessToken,
  });
  return CardSchema.parse(data.card);
}

export async function changeCardStatus(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  status: CardStatus,
  opts?: { ifUpdatedAt?: string; note?: string },
): Promise<Card> {
  const data = await apiRequest<{ card: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/status`,
    {
      method: 'POST',
      body: { status, ...opts },
      getAccessToken,
    },
  );
  return CardSchema.parse(data.card);
}

export async function updateCardPinned(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  pinned: boolean,
  ifUpdatedAt?: string,
): Promise<Card> {
  return updateCard(getAccessToken, cardId, {
    pinned,
    ...(ifUpdatedAt !== undefined ? { ifUpdatedAt } : {}),
  });
}

export async function updateCardNextAction(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  nextAction: {
    nextActionAt: string | null;
    nextActionReason?: 'waiting_on_person' | 'deferred' | 'not_yet_actionable' | 'follow_up' | null;
  },
  ifUpdatedAt?: string,
): Promise<Card> {
  return updateCard(getAccessToken, cardId, {
    nextActionAt: nextAction.nextActionAt,
    nextActionReason: nextAction.nextActionAt === null ? null : nextAction.nextActionReason,
    ...(ifUpdatedAt !== undefined ? { ifUpdatedAt } : {}),
  });
}

export async function updateCardFollowUpAt(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  followUpAt: string | null,
  ifUpdatedAt?: string,
): Promise<Card> {
  return updateCardNextAction(
    getAccessToken,
    cardId,
    {
      nextActionAt: followUpAt,
      nextActionReason: followUpAt === null ? null : 'follow_up',
    },
    ifUpdatedAt,
  );
}

export async function updateCardDeferUntil(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  deferUntil: string | null,
  ifUpdatedAt?: string,
): Promise<Card> {
  return updateCardNextAction(
    getAccessToken,
    cardId,
    {
      nextActionAt: deferUntil,
      nextActionReason: deferUntil === null ? null : 'deferred',
    },
    ifUpdatedAt,
  );
}

export async function rescoreCard(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  opts?: { ifUpdatedAt?: string; note?: string },
): Promise<Card> {
  const data = await apiRequest<{ card: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/rescore`,
    {
      method: 'POST',
      body: opts ?? {},
      getAccessToken,
    },
  );
  return CardSchema.parse(data.card);
}

export async function completeCard(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  opts?: { ifUpdatedAt?: string; note?: string },
): Promise<{ card: Card; recurringReset: boolean }> {
  const data = await apiRequest<{ card: unknown; recurringReset: boolean }>(
    `/api/cards/${encodeURIComponent(cardId)}/complete`,
    {
      method: 'POST',
      body: opts ?? {},
      getAccessToken,
    },
  );
  return {
    card: CardSchema.parse(data.card),
    recurringReset: Boolean(data.recurringReset),
  };
}

function parseIdList(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.some((item) => typeof item !== 'string' || item.length === 0)
  ) {
    throw new ApiError(500, 'INVALID_BULK_RESPONSE', 'Bulk response was not valid');
  }
  return value;
}

export async function bulkUpdateCards(
  getAccessToken: AccessTokenProvider,
  payload: BulkCardUpdate,
  idempotencyKey?: string,
): Promise<Card[]> {
  const data = await apiRequest<{ cards: unknown }>('/api/cards/bulk', {
    method: 'PATCH',
    body: payload,
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
    getAccessToken,
  });
  return CardSchema.array().parse(data.cards);
}

export interface BulkCompleteCardsResult {
  cards: Card[];
  completedCardIds: string[];
  recurringResetCardIds: string[];
}

export async function bulkCompleteCards(
  getAccessToken: AccessTokenProvider,
  payload: BulkCompleteCards,
  idempotencyKey?: string,
): Promise<BulkCompleteCardsResult> {
  const data = await apiRequest<Record<string, unknown>>('/api/cards/bulk/complete', {
    method: 'POST',
    body: payload,
    headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
    getAccessToken,
  });
  return {
    cards: CardSchema.array().parse(data.cards),
    completedCardIds: parseIdList(data.completedCardIds),
    recurringResetCardIds: parseIdList(data.recurringResetCardIds),
  };
}

export async function archiveCard(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  archived: boolean,
  opts?: { ifUpdatedAt?: string; note?: string },
): Promise<Card> {
  const data = await apiRequest<{ card: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/archive`,
    {
      method: 'POST',
      body: { archived, ...opts },
      getAccessToken,
    },
  );
  return CardSchema.parse(data.card);
}
