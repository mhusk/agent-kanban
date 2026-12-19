import { ActivitySchema, type Activity } from '@agent-kanban/shared';
import { apiRequest, type AccessTokenProvider } from './client.js';

export async function fetchCardActivity(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  signal?: AbortSignal,
): Promise<{ activity: Activity[]; nextCursor: string | null }> {
  const data = await apiRequest<{ activity: unknown; nextCursor: string | null }>(
    `/api/cards/${encodeURIComponent(cardId)}/activity`,
    {
      getAccessToken,
      signal,
    },
  );
  return {
    activity: ActivitySchema.array().parse(data.activity),
    nextCursor: data.nextCursor,
  };
}
