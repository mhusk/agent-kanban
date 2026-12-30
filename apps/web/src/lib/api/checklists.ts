import {
  CardSchema,
  ChecklistItemSchema,
  ChecklistSchema,
  type Card,
  type Checklist,
  type ChecklistItem,
  type CreateChecklistInput,
  type ReorderChecklistItemsInput,
  type UpdateChecklistInput,
} from '@agent-kanban/shared';
import { apiRequest, type AccessTokenProvider } from './client.js';

export async function createChecklist(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  payload: Partial<CreateChecklistInput> & { title: string },
): Promise<{ card: Card; checklist: Checklist }> {
  const data = await apiRequest<{ card: unknown; checklist: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/checklists`,
    {
      method: 'POST',
      body: payload,
      getAccessToken,
    },
  );
  return {
    card: CardSchema.parse(data.card),
    checklist: ChecklistSchema.parse(data.checklist),
  };
}

export async function updateChecklist(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  checklistId: string,
  payload: UpdateChecklistInput,
): Promise<{ card: Card; checklist: Checklist }> {
  const data = await apiRequest<{ card: unknown; checklist: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/checklists/${encodeURIComponent(checklistId)}`,
    {
      method: 'PATCH',
      body: payload,
      getAccessToken,
    },
  );
  return {
    card: CardSchema.parse(data.card),
    checklist: ChecklistSchema.parse(data.checklist),
  };
}

export async function deleteChecklist(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  checklistId: string,
): Promise<{ card: Card }> {
  const data = await apiRequest<{ card: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/checklists/${encodeURIComponent(checklistId)}`,
    {
      method: 'DELETE',
      body: {},
      getAccessToken,
    },
  );
  return { card: CardSchema.parse(data.card) };
}

export async function addChecklistItem(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  checklistId: string,
  payload: {
    text: string;
    checked?: boolean;
    declined?: boolean;
    due?: string | null;
    position?: number;
    afterItemId?: string;
    beforeItemId?: string;
  },
): Promise<{ card: Card; item: ChecklistItem }> {
  const data = await apiRequest<{ card: unknown; item: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/checklists/${encodeURIComponent(checklistId)}/items`,
    {
      method: 'POST',
      body: payload,
      getAccessToken,
    },
  );
  return {
    card: CardSchema.parse(data.card),
    item: ChecklistItemSchema.parse(data.item),
  };
}

export async function reorderChecklistItems(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  checklistId: string,
  payload: ReorderChecklistItemsInput,
  idempotencyKey?: string,
): Promise<{ card: Card; checklist: Checklist }> {
  const data = await apiRequest<{ card: unknown; checklist: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/checklists/${encodeURIComponent(checklistId)}/items/reorder`,
    {
      method: 'POST',
      body: payload,
      headers: idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : undefined,
      getAccessToken,
    },
  );
  return {
    card: CardSchema.parse(data.card),
    checklist: ChecklistSchema.parse(data.checklist),
  };
}

export async function updateChecklistItem(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  checklistId: string,
  itemId: string,
  payload: { text?: string; checked?: boolean; declined?: boolean; due?: string | null },
): Promise<{ card: Card; item: ChecklistItem }> {
  const data = await apiRequest<{ card: unknown; item: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/checklists/${encodeURIComponent(checklistId)}/items/${encodeURIComponent(itemId)}`,
    {
      method: 'PATCH',
      body: payload,
      getAccessToken,
    },
  );
  return {
    card: CardSchema.parse(data.card),
    item: ChecklistItemSchema.parse(data.item),
  };
}

export async function deleteChecklistItem(
  getAccessToken: AccessTokenProvider,
  cardId: string,
  checklistId: string,
  itemId: string,
): Promise<{ card: Card }> {
  const data = await apiRequest<{ card: unknown }>(
    `/api/cards/${encodeURIComponent(cardId)}/checklists/${encodeURIComponent(checklistId)}/items/${encodeURIComponent(itemId)}`,
    {
      method: 'DELETE',
      body: {},
      getAccessToken,
    },
  );
  return { card: CardSchema.parse(data.card) };
}
