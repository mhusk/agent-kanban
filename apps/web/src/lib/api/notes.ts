import {
  PublicHouseholdNoteSchema,
  type PublicHouseholdNote,
  type UpdateHouseholdNoteInput,
} from '@agent-kanban/shared';
import { apiRequest, type AccessTokenProvider } from './client.js';

export async function fetchNote(
  getAccessToken: AccessTokenProvider,
  noteId: string,
  signal?: AbortSignal,
): Promise<PublicHouseholdNote> {
  const data = await apiRequest<{ note: unknown }>(`/api/notes/${encodeURIComponent(noteId)}`, {
    getAccessToken,
    signal,
  });
  return PublicHouseholdNoteSchema.parse(data.note);
}

export async function updateNote(
  getAccessToken: AccessTokenProvider,
  noteId: string,
  payload: UpdateHouseholdNoteInput,
): Promise<PublicHouseholdNote> {
  const data = await apiRequest<{ note: unknown }>(`/api/notes/${encodeURIComponent(noteId)}`, {
    method: 'PATCH',
    body: payload,
    getAccessToken,
  });
  return PublicHouseholdNoteSchema.parse(data.note);
}
