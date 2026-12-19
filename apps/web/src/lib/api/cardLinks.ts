import {
  CardSchema,
  LinkAttachmentSchema,
  type Card,
  type CreateLinkAttachmentInput,
  type LinkAttachment,
} from '@agent-kanban/shared';
import { apiRequest, type AccessTokenProvider } from './client.js';

export async function addCardLink(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  payload: CreateLinkAttachmentInput,
): Promise<{ card: Card; link: LinkAttachment }> {
  const data = await apiRequest<{ card: unknown; link: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/links`,
    {
      method: 'POST',
      body: payload,
      getAccessToken,
    },
  );
  return {
    card: CardSchema.parse(data.card),
    link: LinkAttachmentSchema.parse(data.link),
  };
}

export async function deleteCardLink(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  linkId: string,
): Promise<{ card: Card }> {
  const data = await apiRequest<{ card: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/links/${encodeURIComponent(linkId)}`,
    {
      method: 'DELETE',
      body: {},
      getAccessToken,
    },
  );
  return { card: CardSchema.parse(data.card) };
}
