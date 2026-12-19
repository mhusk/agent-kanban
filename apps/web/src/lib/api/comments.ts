import { CardSchema, CommentSchema, type Card, type Comment } from '@agent-kanban/shared';
import { apiRequest, type AccessTokenProvider } from './client.js';

export async function fetchCardComments(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  signal?: AbortSignal,
): Promise<Comment[]> {
  const data = await apiRequest<{ comments: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/comments`,
    {
      getAccessToken,
      signal,
    },
  );
  return CommentSchema.array().parse(data.comments);
}

export async function createCardComment(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  text: string,
  note?: string,
): Promise<{ comment: Comment; card: Card }> {
  const data = await apiRequest<{ comment: unknown; card: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/comments`,
    {
      method: 'POST',
      body: { text, ...(note ? { note } : {}) },
      getAccessToken,
    },
  );
  return {
    comment: CommentSchema.parse(data.comment),
    card: CardSchema.parse(data.card),
  };
}
