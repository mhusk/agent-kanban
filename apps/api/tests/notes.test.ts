import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AgentConnection, Card, PublicHouseholdNote } from '@agent-kanban/shared';
import { seedEmulator } from '../../../scripts/seed-emulator.js';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const REGION = 'us-central1';
const FUNCTIONS_HOST = process.env.FUNCTIONS_EMULATOR_HOST ?? '127.0.0.1:5001';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = `http://${FUNCTIONS_HOST}/${PROJECT_ID}/${REGION}/api`;

const FACT_BODY = 'The butterfly house at Northwind Zoo opens at noon.';
const CORRECTED_BODY = 'The butterfly house at Northwind Zoo opens at one.';

interface TagSummary {
  tag: string;
  openCount: number;
  totalCount: number;
  noteCount: number;
  lastUsedAt: string;
}

interface ErrorBody {
  error: { code: string; message: string };
}

function getTestFirestore(): Firestore {
  process.env.FIRESTORE_EMULATOR_HOST = FIRESTORE_HOST;
  const app = getApps().length > 0 ? getApp() : initializeApp({ projectId: PROJECT_ID });
  return getFirestore(app);
}

async function clearFirestoreEmulator(): Promise<void> {
  const res = await fetch(
    `http://${FIRESTORE_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: 'DELETE' },
  );
  if (!res.ok) {
    throw new Error(`Failed to clear Firestore emulator: HTTP ${res.status}`);
  }
}

async function getAuthToken(handle: 'alex' | 'sam'): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/dev/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle }),
  });
  if (!res.ok) {
    throw new Error(`Failed to get dev token for ${handle}: HTTP ${res.status}`);
  }
  const data = (await res.json()) as { token: string };
  return data.token;
}

async function apiRequest<T>(
  path: string,
  options: {
    method?: string;
    token: string;
    body?: unknown;
    headers?: Record<string, string>;
  },
): Promise<{ status: number; headers: Headers; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      authorization: `Bearer ${options.token}`,
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const data = (await res.json()) as T;
  return { status: res.status, headers: res.headers, data };
}

describe('Household notes (Emulator)', () => {
  let db: Firestore;
  let alexToken: string;
  let samToken: string;
  let alexApiKey: string;

  beforeAll(async () => {
    db = getTestFirestore();
    await clearFirestoreEmulator();
    await seedEmulator(db);
    alexToken = await getAuthToken('alex');
    samToken = await getAuthToken('sam');

    const connRes = await apiRequest<{ connection: AgentConnection; apiKey: string }>(
      '/api/agent-connections',
      {
        method: 'POST',
        token: alexToken,
        body: { platform: 'Household Notes Bot' },
      },
    );
    expect(connRes.status).toBe(201);
    alexApiKey = connRes.data.apiKey;
  });

  it('stores a durable fact, hides it from the other person, and writes no note events', async () => {
    const cardRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Plan the Northwind outing',
        awareUserIds: ['user-sam'],
      },
    });
    expect(cardRes.status).toBe(201);
    const card = cardRes.data.card;
    const eventsBeforeNotes = (await db.collection('events').get()).size;

    const indexRes = await apiRequest<{ id: string; note: PublicHouseholdNote }>('/api/notes', {
      method: 'POST',
      token: alexApiKey,
      headers: {
        'X-Agent-Name': 'Household Notes Bot',
        'Idempotency-Key': 'notes-index-001',
      },
      body: {
        title: 'Household index',
        body: 'Start here. Facts live on tagged notes.',
        tags: ['index'],
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
      },
    });
    expect(indexRes.status).toBe(201);
    expect(indexRes.data.note.tags).toEqual(['index']);
    expect(indexRes.data.note).not.toHaveProperty('searchTokens');
    expect(indexRes.data.note.createdBy.actorType).toBe('agent');
    expect(indexRes.data.note.createdBy.agentName).toBe('Household Notes Bot');

    const replay = await apiRequest<{ id: string; note: PublicHouseholdNote }>('/api/notes', {
      method: 'POST',
      token: alexApiKey,
      headers: {
        'X-Agent-Name': 'Household Notes Bot',
        'Idempotency-Key': 'notes-index-001',
      },
      body: {
        title: 'Household index',
        body: 'Start here. Facts live on tagged notes.',
        tags: ['index'],
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
      },
    });
    expect(replay.status).toBe(201);
    expect(replay.headers.get('x-idempotent-replay')).toBe('true');
    expect(replay.data.id).toBe(indexRes.data.id);

    const factRes = await apiRequest<{ id: string; note: PublicHouseholdNote }>('/api/notes', {
      method: 'POST',
      token: alexApiKey,
      headers: { 'X-Agent-Name': 'Household Notes Bot' },
      body: {
        title: 'Northwind Zoo',
        body: FACT_BODY,
        tags: ['outings'],
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
        linkedNoteIds: [indexRes.data.id],
        linkedCardIds: [card.id],
      },
    });
    expect(factRes.status).toBe(201);
    const fact = factRes.data.note;
    expect(fact.linkedNoteIds).toEqual([indexRes.data.id]);
    expect(fact.linkedCardIds).toEqual([card.id]);

    const indexAfter = await apiRequest<{ note: PublicHouseholdNote }>(
      `/api/notes/${indexRes.data.id}`,
      { token: alexToken },
    );
    expect(indexAfter.status).toBe(200);
    expect(indexAfter.data.note.linkedNoteIds).toEqual([fact.id]);

    const alexCard = await apiRequest<{ card: Card }>(`/api/cards/${card.id}`, {
      token: alexToken,
    });
    expect(alexCard.status).toBe(200);
    expect(alexCard.data.card.linkedNoteIds).toEqual([fact.id]);
    expect(alexCard.data.card.lastTouchedAt).toBe(card.lastTouchedAt);
    expect(alexCard.data.card.updatedAt).not.toBe(card.updatedAt);

    const samNote = await apiRequest<ErrorBody>(`/api/notes/${fact.id}`, { token: samToken });
    expect(samNote.status).toBe(404);
    expect(samNote.data.error.code).toBe('NOTE_NOT_FOUND');

    const samCard = await apiRequest<{ card: Card }>(`/api/cards/${card.id}`, { token: samToken });
    expect(samCard.status).toBe(200);
    expect(samCard.data.card.linkedNoteIds).not.toContain(fact.id);

    const listed = await apiRequest<{ notes: PublicHouseholdNote[] }>('/api/notes?tag=index', {
      token: alexToken,
    });
    expect(listed.status).toBe(200);
    expect(listed.data.notes.map((note) => note.id)).toContain(indexRes.data.id);

    const search = await apiRequest<{
      notes: Array<{ id: string; excerpt: string; body?: string }>;
    }>('/api/notes/search?q=northwind%20zoo', { token: alexToken });
    expect(search.status).toBe(200);
    expect(search.data.notes.map((note) => note.id)).toContain(fact.id);
    const hit = search.data.notes.find((note) => note.id === fact.id);
    expect(hit?.excerpt.toLowerCase()).toContain('northwind zoo');
    expect(hit).not.toHaveProperty('body');

    const samSearch = await apiRequest<{ notes: Array<{ id: string }> }>(
      '/api/notes/search?query=northwind',
      { token: samToken },
    );
    expect(samSearch.data.notes.map((note) => note.id)).not.toContain(fact.id);

    const corrected = await apiRequest<{ note: PublicHouseholdNote }>(`/api/notes/${fact.id}`, {
      method: 'PATCH',
      token: alexApiKey,
      headers: { 'X-Agent-Name': 'Household Notes Bot' },
      body: { body: CORRECTED_BODY, ifUpdatedAt: fact.updatedAt },
    });
    expect(corrected.status).toBe(200);
    expect(corrected.data.note.body).toBe(CORRECTED_BODY);

    const stale = await apiRequest<ErrorBody>(`/api/notes/${fact.id}`, {
      method: 'PATCH',
      token: alexToken,
      body: { title: 'Stale title', ifUpdatedAt: fact.updatedAt },
    });
    expect(stale.status).toBe(409);
    expect(stale.data.error.code).toBe('CONFLICT');

    const eventsAfterNotes = (await db.collection('events').get()).size;
    expect(eventsAfterNotes).toBe(eventsBeforeNotes);

    const tags = await apiRequest<{ tags: TagSummary[] }>('/api/tags', { token: alexToken });
    const outings = tags.data.tags.find((summary) => summary.tag === 'outings');
    expect(outings).toMatchObject({ openCount: 0, totalCount: 0, noteCount: 1 });

    const renamed = await apiRequest<{ updatedCount: number; notesUpdated: number }>(
      '/api/tags/rename',
      {
        method: 'POST',
        token: alexToken,
        body: { fromTag: 'outings', toTag: 'picnics' },
      },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.data.updatedCount).toBe(0);
    expect(renamed.data.notesUpdated).toBe(1);
    expect((await db.collection('events').get()).size).toBe(eventsBeforeNotes);

    const renamedNote = await apiRequest<{ note: PublicHouseholdNote }>(`/api/notes/${fact.id}`, {
      token: alexToken,
    });
    expect(renamedNote.data.note.tags).toEqual(['picnics']);

    const archived = await apiRequest<{ note: PublicHouseholdNote }>(`/api/notes/${fact.id}`, {
      method: 'PATCH',
      token: alexToken,
      body: { archived: true },
    });
    expect(archived.status).toBe(200);
    expect(archived.data.note.archived).toBe(true);
    expect(archived.data.note.linkedNoteIds).toEqual([indexRes.data.id]);

    const defaultList = await apiRequest<{ notes: PublicHouseholdNote[] }>('/api/notes', {
      token: alexToken,
    });
    expect(defaultList.data.notes.map((note) => note.id)).not.toContain(fact.id);

    const archivedList = await apiRequest<{ notes: PublicHouseholdNote[] }>(
      '/api/notes?archived=true',
      { token: alexToken },
    );
    expect(archivedList.data.notes.map((note) => note.id)).toContain(fact.id);

    const fullList = await apiRequest<{ notes: PublicHouseholdNote[] }>(
      '/api/notes?archived=all&view=full',
      { token: alexToken },
    );
    expect(fullList.status).toBe(200);
    const listedFact = fullList.data.notes.find((note) => note.id === fact.id);
    expect(listedFact?.body).toBe(CORRECTED_BODY);
    expect(listedFact).not.toHaveProperty('searchTokens');

    const removedExport = await apiRequest<ErrorBody>('/api/notes/export?archived=all', {
      token: alexToken,
    });
    expect(removedExport.status).toBe(404);

    const removedArchive = await apiRequest<ErrorBody>(`/api/notes/${fact.id}/archive`, {
      method: 'POST',
      token: alexToken,
      body: {},
    });
    expect(removedArchive.status).toBe(404);
  });

  it('keeps a hidden note link when the other person replaces the visible set', async () => {
    const privateNote = await apiRequest<{ id: string; note: PublicHouseholdNote }>('/api/notes', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Alex private context',
        body: 'Only Alex should see this link target.',
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
      },
    });
    expect(privateNote.status).toBe(201);

    const sharedNote = await apiRequest<{ id: string; note: PublicHouseholdNote }>('/api/notes', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Shared outing note',
        body: 'Sam can read this note.',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
        linkedNoteIds: [privateNote.data.id],
      },
    });
    expect(sharedNote.status).toBe(201);
    expect(sharedNote.data.note.linkedNoteIds).toEqual([privateNote.data.id]);

    const samView = await apiRequest<{ note: PublicHouseholdNote }>(
      `/api/notes/${sharedNote.data.id}`,
      { token: samToken },
    );
    expect(samView.status).toBe(200);
    expect(samView.data.note.linkedNoteIds).toEqual([]);

    const samReplace = await apiRequest<{ note: PublicHouseholdNote }>(
      `/api/notes/${sharedNote.data.id}`,
      {
        method: 'PATCH',
        token: samToken,
        body: { linkedNoteIds: [] },
      },
    );
    expect(samReplace.status).toBe(200);
    expect(samReplace.data.note.linkedNoteIds).toEqual([]);

    const alexView = await apiRequest<{ note: PublicHouseholdNote }>(
      `/api/notes/${sharedNote.data.id}`,
      { token: alexToken },
    );
    expect(alexView.data.note.linkedNoteIds).toEqual([privateNote.data.id]);

    const samLeak = await apiRequest<ErrorBody>(`/api/notes/${sharedNote.data.id}`, {
      method: 'PATCH',
      token: samToken,
      body: { linkedNoteIds: [privateNote.data.id] },
    });
    expect(samLeak.status).toBe(404);
    expect(samLeak.data.error.code).toBe('NOTE_NOT_FOUND');

    const selfLink = await apiRequest<ErrorBody>(`/api/notes/${sharedNote.data.id}`, {
      method: 'PATCH',
      token: alexToken,
      body: { linkedNoteIds: [sharedNote.data.id] },
    });
    expect(selfLink.status).toBe(400);
    expect(selfLink.data.error.code).toBe('VALIDATION_ERROR');
  });

  it('emits a card event when a person changes linked notes and leaves lastTouchedAt alone', async () => {
    const cardRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: { title: 'Link target card', awareUserIds: [] },
    });
    expect(cardRes.status).toBe(201);
    const noteRes = await apiRequest<{ id: string }>('/api/notes', {
      method: 'POST',
      token: alexToken,
      body: { title: 'Card link note', body: 'Attached from the card.', awareUserIds: [] },
    });
    expect(noteRes.status).toBe(201);
    const eventsBefore = (await db.collection('events').get()).size;

    const linked = await apiRequest<{ card: Card }>(`/api/cards/${cardRes.data.card.id}`, {
      method: 'PATCH',
      token: alexToken,
      body: { linkedNoteIds: [noteRes.data.id] },
    });
    expect(linked.status).toBe(200);
    expect(linked.data.card.linkedNoteIds).toEqual([noteRes.data.id]);
    expect(linked.data.card.lastTouchedAt).toBe(cardRes.data.card.lastTouchedAt);

    const noteAfter = await apiRequest<{ note: PublicHouseholdNote }>(
      `/api/notes/${noteRes.data.id}`,
      {
        token: alexToken,
      },
    );
    expect(noteAfter.data.note.linkedCardIds).toEqual([cardRes.data.card.id]);
    expect((await db.collection('events').get()).size).toBe(eventsBefore + 1);
  });
});
