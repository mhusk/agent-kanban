import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it } from 'vitest';
import type {
  Activity,
  PublicCard as Card,
  Checklist,
  ChecklistItem,
  LinkAttachment,
} from '@agent-kanban/shared';
import { seedEmulator } from '../../../scripts/seed-emulator.js';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const REGION = 'us-central1';
const FUNCTIONS_HOST = process.env.FUNCTIONS_EMULATOR_HOST ?? '127.0.0.1:5001';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = `http://${FUNCTIONS_HOST}/${PROJECT_ID}/${REGION}/api`;

interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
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

describe('Checklists CRUD/toggle, link attachments & full-text token search (Emulator)', () => {
  let db: Firestore;
  let alexToken: string;
  let samToken: string;

  beforeAll(async () => {
    db = getTestFirestore();
    await clearFirestoreEmulator();
    await seedEmulator(db);
    alexToken = await getAuthToken('alex');
    samToken = await getAuthToken('sam');
  });

  it('supports checklist CRUD, item toggling, activity logging, and search token updates', async () => {
    const created = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Winterize outdoor faucet',
        description: 'Shut off interior valve and drain exterior spigot before freeze.',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
      },
    });
    expect(created.status).toBe(201);
    const cardId = created.data.card.id;

    // 1. Create checklist with initial items
    const addChecklist = await apiRequest<{ card: Card; checklist: Checklist }>(
      `/api/cards/${cardId}/checklists`,
      {
        method: 'POST',
        token: alexToken,
        body: {
          title: 'Shutoff Steps',
          items: [
            { text: 'Locate basement brass valve', checked: false },
            { text: 'Attach insulated foam cover', checked: true },
          ],
          note: 'Initial winterization checklist',
        },
      },
    );
    expect(addChecklist.status).toBe(201);
    const checklistId = addChecklist.data.checklist.id;
    expect(addChecklist.data.checklist.items).toHaveLength(2);
    expect('searchTokens' in addChecklist.data.card).toBe(false);
    const afterAddSnap = await db.collection('cards').doc(cardId).get();
    expect(afterAddSnap.data()?.searchTokens).toContain('basement');
    expect(afterAddSnap.data()?.searchTokens).toContain('foam');

    // 2. Rename & replace items
    const existingItem = addChecklist.data.checklist.items[0]!;
    const renamed = await apiRequest<{ card: Card; checklist: Checklist }>(
      `/api/cards/${cardId}/checklists/${checklistId}`,
      {
        method: 'PATCH',
        token: samToken,
        body: {
          title: 'Basement Shutoff Steps',
          items: [
            { id: existingItem.id, text: 'Close basement brass ball valve', checked: false },
            { text: 'Open outdoor bleeder cap', checked: false },
          ],
          note: 'Clarified valve type',
        },
      },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.data.checklist.title).toBe('Basement Shutoff Steps');
    expect(renamed.data.checklist.items).toHaveLength(2);
    expect('searchTokens' in renamed.data.card).toBe(false);
    const afterRenameSnap = await db.collection('cards').doc(cardId).get();
    expect(afterRenameSnap.data()?.searchTokens).toContain('bleeder');

    // Stale ifUpdatedAt returns 409
    const staleUpdate = await apiRequest<ApiErrorBody>(
      `/api/cards/${cardId}/checklists/${checklistId}`,
      {
        method: 'PATCH',
        token: alexToken,
        body: {
          title: 'Stale overwrite',
          ifUpdatedAt: created.data.card.updatedAt,
        },
      },
    );
    expect(staleUpdate.status).toBe(409);
    expect(staleUpdate.data.error.code).toBe('CONFLICT');

    // 3. Add item
    const addedItem = await apiRequest<{ card: Card; item: ChecklistItem }>(
      `/api/cards/${cardId}/checklists/${checklistId}/items`,
      {
        method: 'POST',
        token: alexToken,
        body: {
          text: 'Store garden hose in shed',
          note: 'Prevent hose cracking',
        },
      },
    );
    expect(addedItem.status).toBe(201);
    const hoseItemId = addedItem.data.item.id;
    expect(addedItem.data.item.checked).toBe(false);
    expect('searchTokens' in addedItem.data.card).toBe(false);
    const afterItemAddSnap = await db.collection('cards').doc(cardId).get();
    expect(afterItemAddSnap.data()?.searchTokens).toContain('garden');

    // Search finds word in newly added checklist item
    const searchGarden = await apiRequest<{ cards: Card[] }>('/api/cards/search?q=garden+hose', {
      token: samToken,
    });
    expect(searchGarden.status).toBe(200);
    expect(searchGarden.data.cards.map((c) => c.id)).toContain(cardId);

    // 4. Toggle item checked and edit text
    const toggledItem = await apiRequest<{ card: Card; item: ChecklistItem }>(
      `/api/cards/${cardId}/checklists/${checklistId}/items/${hoseItemId}`,
      {
        method: 'PATCH',
        token: samToken,
        body: {
          checked: true,
          text: 'Coil garden hose inside garage',
          note: 'Done after draining',
        },
      },
    );
    expect(toggledItem.status).toBe(200);
    expect(toggledItem.data.item.checked).toBe(true);
    expect(toggledItem.data.item.text).toBe('Coil garden hose inside garage');
    expect('searchTokens' in toggledItem.data.card).toBe(false);
    const afterToggleSnap = await db.collection('cards').doc(cardId).get();
    expect(afterToggleSnap.data()?.searchTokens).toContain('coil');
    expect(afterToggleSnap.data()?.searchTokens).not.toContain('shed');

    // 5. Delete item & verify search tokens update
    const deletedItem = await apiRequest<{ card: Card }>(
      `/api/cards/${cardId}/checklists/${checklistId}/items/${hoseItemId}`,
      {
        method: 'DELETE',
        token: alexToken,
        body: { note: 'Moved hose task elsewhere' },
      },
    );
    expect(deletedItem.status).toBe(200);
    expect('searchTokens' in deletedItem.data.card).toBe(false);
    const afterDeleteItemSnap = await db.collection('cards').doc(cardId).get();
    expect(afterDeleteItemSnap.data()?.searchTokens).not.toContain('coil');

    const searchCoilAfterDelete = await apiRequest<{ cards: Card[] }>('/api/cards/search?q=coil', {
      token: alexToken,
    });
    expect(searchCoilAfterDelete.status).toBe(200);
    expect(searchCoilAfterDelete.data.cards.map((c) => c.id)).not.toContain(cardId);

    // 6. Delete checklist
    const deletedChecklist = await apiRequest<{ card: Card }>(
      `/api/cards/${cardId}/checklists/${checklistId}`,
      {
        method: 'DELETE',
        token: alexToken,
        body: { note: 'Checklist superseded' },
      },
    );
    expect(deletedChecklist.status).toBe(200);
    expect(deletedChecklist.data.card.checklists).toHaveLength(0);
    expect('searchTokens' in deletedChecklist.data.card).toBe(false);
    const afterDeleteChecklistSnap = await db.collection('cards').doc(cardId).get();
    expect(afterDeleteChecklistSnap.data()?.searchTokens).not.toContain('bleeder');

    // Verify activity entries recorded all checklist actions
    const activityRes = await apiRequest<{ activity: Activity[] }>(
      `/api/cards/${cardId}/activity?limit=20`,
      { token: alexToken },
    );
    expect(activityRes.status).toBe(200);
    const actions = activityRes.data.activity.map((entry) => entry.action);
    expect(actions).toContain('card.checklist_created');
    expect(actions).toContain('card.checklist_updated');
    expect(actions).toContain('card.checklist_item_added');
    expect(actions).toContain('card.checklist_item_updated');
    expect(actions).toContain('card.checklist_item_deleted');
    expect(actions).toContain('card.checklist_deleted');
  });

  it('adds and deletes valid link attachments, rejects invalid protocols, and enforces visibility', async () => {
    const privateCardRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Private espresso grinder research',
        description: 'Compare conical burr grinders with quiet motors.',
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
        checklists: [
          {
            title: 'Models',
            items: [{ text: 'Check Niche Zero warranty' }],
          },
        ],
      },
    });
    expect(privateCardRes.status).toBe(201);
    const privateId = privateCardRes.data.card.id;

    // Invalid URL protocols rejected with 400
    const badProto = await apiRequest<ApiErrorBody>(`/api/cards/${privateId}/links`, {
      method: 'POST',
      token: alexToken,
      body: { url: 'javascript:alert(1)', label: 'Bad' },
    });
    expect(badProto.status).toBe(400);

    const ftpProto = await apiRequest<ApiErrorBody>(`/api/cards/${privateId}/links`, {
      method: 'POST',
      token: alexToken,
      body: { url: 'ftp://example.test/manual.pdf' },
    });
    expect(ftpProto.status).toBe(400);

    // Valid link attachment succeeds & logs activity
    const addedLink = await apiRequest<{ card: Card; link: LinkAttachment }>(
      `/api/cards/${privateId}/links`,
      {
        method: 'POST',
        token: alexToken,
        body: {
          url: 'https://example.test/grinder-review',
          label: 'Grinder review',
          note: 'Reference benchmark',
        },
      },
    );
    expect(addedLink.status).toBe(201);
    const linkId = addedLink.data.link.id;
    expect(addedLink.data.card.links).toHaveLength(1);

    // Sam gets 404 on Alex's private card checklists & links
    const samChecklist = await apiRequest<ApiErrorBody>(`/api/cards/${privateId}/checklists`, {
      method: 'POST',
      token: samToken,
      body: { title: 'Unauthorized' },
    });
    expect(samChecklist.status).toBe(404);

    const samLink = await apiRequest<ApiErrorBody>(`/api/cards/${privateId}/links`, {
      method: 'POST',
      token: samToken,
      body: { url: 'https://example.test/sneaky' },
    });
    expect(samLink.status).toBe(404);

    const samDeleteLink = await apiRequest<ApiErrorBody>(
      `/api/cards/${privateId}/links/${linkId}`,
      {
        method: 'DELETE',
        token: samToken,
      },
    );
    expect(samDeleteLink.status).toBe(404);

    // Alex deletes link cleanly
    const removedLink = await apiRequest<{ card: Card }>(
      `/api/cards/${privateId}/links/${linkId}`,
      {
        method: 'DELETE',
        token: alexToken,
        body: { note: 'Outdated link' },
      },
    );
    expect(removedLink.status).toBe(200);
    expect(removedLink.data.card.links).toHaveLength(0);

    const activityRes = await apiRequest<{ activity: Activity[] }>(
      `/api/cards/${privateId}/activity`,
      { token: alexToken },
    );
    const actions = activityRes.data.activity.map((entry) => entry.action);
    expect(actions).toContain('card.link_added');
    expect(actions).toContain('card.link_removed');
  });

  it('searches across title, description, and checklist items with prefix & multi-term matching and visibility isolation', async () => {
    // Search across title ("HVAC") + description ("filter") + checklist ("vent") on seeded card-seed-1
    const multiTerm = await apiRequest<{ cards: Card[] }>('/api/cards/search?q=hvac+filter+vent', {
      token: samToken,
    });
    expect(multiTerm.status).toBe(200);
    expect(multiTerm.data.cards.map((c) => c.id)).toContain('card-seed-1');

    // Prefix search ("maint" -> "maintenance")
    const prefixSearch = await apiRequest<{ cards: Card[] }>('/api/cards/search?q=maint', {
      token: samToken,
    });
    expect(prefixSearch.status).toBe(200);
    expect(prefixSearch.data.cards.map((c) => c.id)).toContain('card-seed-1');

    // Multi-word AND semantics: adding an unmatched term excludes the card
    const partialMismatch = await apiRequest<{ cards: Card[] }>(
      '/api/cards/search?q=hvac+xylophone',
      { token: alexToken },
    );
    expect(partialMismatch.status).toBe(200);
    expect(partialMismatch.data.cards).toHaveLength(0);

    // Visibility isolation: Alex finds his private "espresso" / "burr" / "warranty" card; Sam does not
    const alexPrivateSearch = await apiRequest<{ cards: Card[] }>(
      '/api/cards/search?q=espresso+warranty',
      { token: alexToken },
    );
    expect(alexPrivateSearch.status).toBe(200);
    expect(alexPrivateSearch.data.cards.some((c) => c.title.includes('espresso'))).toBe(true);

    const samPrivateSearch = await apiRequest<{ cards: Card[] }>(
      '/api/cards/search?q=espresso+warranty',
      { token: samToken },
    );
    expect(samPrivateSearch.status).toBe(200);
    expect(samPrivateSearch.data.cards).toHaveLength(0);

    // Archived filtering on search
    const archivedCreate = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Old archived telescope calibration',
        awareUserIds: ['user-sam'],
      },
    });
    expect(archivedCreate.status).toBe(201);
    const archivedId = archivedCreate.data.card.id;

    await apiRequest(`/api/cards/${archivedId}/archive`, {
      method: 'POST',
      token: alexToken,
      body: { archived: true },
    });

    const defaultSearch = await apiRequest<{ cards: Card[] }>('/api/cards/search?q=telescope', {
      token: samToken,
    });
    expect(defaultSearch.status).toBe(200);
    expect(defaultSearch.data.cards.map((c) => c.id)).not.toContain(archivedId);

    const archivedOnlySearch = await apiRequest<{ cards: Card[] }>(
      '/api/cards/search?q=telescope&archived=true',
      { token: samToken },
    );
    expect(archivedOnlySearch.status).toBe(200);
    expect(archivedOnlySearch.data.cards.map((c) => c.id)).toContain(archivedId);

    const allSearch = await apiRequest<{ cards: Card[] }>(
      '/api/cards/search?q=telescope&archived=all',
      { token: samToken },
    );
    expect(allSearch.status).toBe(200);
    expect(allSearch.data.cards.map((c) => c.id)).toContain(archivedId);

    // Empty q rejected with 400
    const emptyQ = await apiRequest<ApiErrorBody>('/api/cards/search?q=', {
      token: alexToken,
    });
    expect(emptyQ.status).toBe(400);
  });

  it('rolls the card due date up from open checklist item dates', async () => {
    const created = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Pack the lake cabin',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
        checklists: [
          {
            title: 'Before leaving',
            items: [
              { text: 'Shut the water', due: '2026-12-05' },
              { text: 'Lock the shed', due: '2026-12-10' },
            ],
          },
        ],
      },
    });
    expect(created.status).toBe(201);
    expect(created.data.card.due).toBe('2026-12-05');
    expect(created.data.card.dueHasTime).toBe(false);
    const cardId = created.data.card.id;
    const checklistId = created.data.card.checklists[0]!.id;
    const fifth = created.data.card.checklists[0]!.items.find(
      (entry) => entry.due === '2026-12-05',
    )!;
    const tenth = created.data.card.checklists[0]!.items.find(
      (entry) => entry.due === '2026-12-10',
    )!;

    await db.collection('cards').doc(cardId).update({
      dueSoonNotifiedAt: '2026-12-01T12:00:00.000Z',
      overdueNotifiedAt: '2026-12-02T12:00:00.000Z',
    });

    const checkedFifth = await apiRequest<{ card: Card; item: ChecklistItem }>(
      `/api/cards/${cardId}/checklists/${checklistId}/items/${fifth.id}`,
      {
        method: 'PATCH',
        token: alexToken,
        body: { checked: true },
      },
    );
    expect(checkedFifth.status).toBe(200);
    expect(checkedFifth.data.card.due).toBe('2026-12-10');
    expect(checkedFifth.data.card.dueSoonNotifiedAt).toBeNull();
    expect(checkedFifth.data.card.overdueNotifiedAt).toBeNull();

    const activity = await apiRequest<{ activity: Activity[] }>(`/api/cards/${cardId}/activity`, {
      token: alexToken,
    });
    const checkedAct = activity.data.activity.find(
      (entry) => entry.action === 'card.checklist_item_updated',
    );
    expect(checkedAct?.diff.due).toEqual({ from: '2026-12-05', to: '2026-12-10' });

    const checkedTenth = await apiRequest<{ card: Card }>(
      `/api/cards/${cardId}/checklists/${checklistId}/items/${tenth.id}`,
      {
        method: 'PATCH',
        token: alexToken,
        body: { checked: true },
      },
    );
    expect(checkedTenth.status).toBe(200);
    expect(checkedTenth.data.card.due).toBeNull();
    expect(checkedTenth.data.card.dueHasTime).toBe(false);

    const reopened = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Return to the lake cabin',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
        checklists: [
          {
            title: 'Open up',
            items: [
              { text: 'Turn the water on', due: '2026-12-05' },
              { text: 'Unlock the shed', due: '2026-12-10' },
            ],
          },
        ],
      },
    });
    expect(reopened.status).toBe(201);
    const reopenChecklist = reopened.data.card.checklists[0]!;
    const earliest = reopenChecklist.items.find((entry) => entry.due === '2026-12-05')!;
    const deleted = await apiRequest<{ card: Card }>(
      `/api/cards/${reopened.data.card.id}/checklists/${reopenChecklist.id}/items/${earliest.id}`,
      { method: 'DELETE', token: alexToken },
    );
    expect(deleted.status).toBe(200);
    expect(deleted.data.card.due).toBe('2026-12-10');

    const undated = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Buy groceries',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
        due: '2026-12-20',
        checklists: [{ title: 'Store', items: [{ text: 'Milk' }] }],
      },
    });
    expect(undated.status).toBe(201);
    expect(undated.data.card.due).toBe('2026-12-20');
    const milk = undated.data.card.checklists[0]!.items[0]!;
    const toggledMilk = await apiRequest<{ card: Card }>(
      `/api/cards/${undated.data.card.id}/checklists/${undated.data.card.checklists[0]!.id}/items/${milk.id}`,
      {
        method: 'PATCH',
        token: alexToken,
        body: { checked: true },
      },
    );
    expect(toggledMilk.status).toBe(200);
    expect(toggledMilk.data.card.due).toBe('2026-12-20');

    const hidden = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Private packing list',
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
        checklists: [{ title: 'Bag', items: [{ text: 'Raincoat', due: '2026-12-05' }] }],
      },
    });
    expect(hidden.status).toBe(201);
    const hiddenItem = hidden.data.card.checklists[0]!.items[0]!;
    const samPatch = await apiRequest<ApiErrorBody>(
      `/api/cards/${hidden.data.card.id}/checklists/${hidden.data.card.checklists[0]!.id}/items/${hiddenItem.id}`,
      {
        method: 'PATCH',
        token: samToken,
        body: { due: '2026-12-10' },
      },
    );
    expect(samPatch.status).toBe(404);
  });

  it('does not replace a firm or explicit card due when a checklist item has a date', async () => {
    const firm = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'File the quarterly report',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
        due: '2026-12-18',
        dueFirm: true,
      },
    });
    expect(firm.status).toBe(201);
    expect(firm.data.card.due).toBe('2026-12-18');
    expect(firm.data.card.dueFirm).toBe(true);

    const firmChecklist = await apiRequest<{ card: Card; checklist: Checklist }>(
      `/api/cards/${firm.data.card.id}/checklists`,
      {
        method: 'POST',
        token: alexToken,
        body: {
          title: 'Prep',
          items: [{ text: 'Pull last quarter figures', due: '2026-12-08' }],
        },
      },
    );
    expect(firmChecklist.status).toBe(201);
    expect(firmChecklist.data.card.due).toBe('2026-12-18');
    expect(firmChecklist.data.card.dueFirm).toBe(true);
    expect(firmChecklist.data.card.dueHasTime).toBe(false);
    expect(firmChecklist.data.checklist.items[0]?.due).toBe('2026-12-08');

    const explicit = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Book the cabin',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
        due: '2026-12-18T15:00:00.000Z',
        dueHasTime: true,
        dueFirm: false,
      },
    });
    expect(explicit.status).toBe(201);

    const explicitChecklist = await apiRequest<{ card: Card }>(
      `/api/cards/${explicit.data.card.id}/checklists`,
      {
        method: 'POST',
        token: alexToken,
        body: {
          title: 'Before leaving',
          items: [{ text: 'Shut the water', due: '2026-12-08' }],
        },
      },
    );
    expect(explicitChecklist.status).toBe(201);
    expect(explicitChecklist.data.card.due).toBe('2026-12-18T15:00:00.000Z');
    expect(explicitChecklist.data.card.dueHasTime).toBe(true);
    expect(explicitChecklist.data.card.dueFirm).toBe(false);

    const empty = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Pack the day bag',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
      },
    });
    expect(empty.status).toBe(201);
    expect(empty.data.card.due).toBeNull();

    const emptyChecklist = await apiRequest<{ card: Card }>(
      `/api/cards/${empty.data.card.id}/checklists`,
      {
        method: 'POST',
        token: alexToken,
        body: {
          title: 'Bag',
          items: [{ text: 'Raincoat', due: '2026-12-08' }],
        },
      },
    );
    expect(emptyChecklist.status).toBe(201);
    expect(emptyChecklist.data.card.due).toBe('2026-12-08');
    expect(emptyChecklist.data.card.dueHasTime).toBe(false);

    const derived = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Order the filter',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
      },
    });
    expect(derived.status).toBe(201);
    const derivedChecklist = await apiRequest<{ card: Card; checklist: Checklist }>(
      `/api/cards/${derived.data.card.id}/checklists`,
      {
        method: 'POST',
        token: alexToken,
        body: {
          title: 'Order',
          items: [{ text: 'Check the model number', due: '2026-12-18' }],
        },
      },
    );
    expect(derivedChecklist.status).toBe(201);
    expect(derivedChecklist.data.card.due).toBe('2026-12-18');

    const firmed = await apiRequest<{ card: Card }>(`/api/cards/${derived.data.card.id}`, {
      method: 'PATCH',
      token: alexToken,
      body: { dueFirm: true },
    });
    expect(firmed.status).toBe(200);
    expect(firmed.data.card.dueFirm).toBe(true);

    const earlierItem = await apiRequest<{ card: Card }>(
      `/api/cards/${derived.data.card.id}/checklists/${derivedChecklist.data.checklist.id}/items`,
      {
        method: 'POST',
        token: alexToken,
        body: { text: 'Call the supplier', due: '2026-12-08' },
      },
    );
    expect(earlierItem.status).toBe(201);
    expect(earlierItem.data.card.due).toBe('2026-12-18');
    expect(earlierItem.data.card.dueFirm).toBe(true);
    expect(earlierItem.data.card.dueHasTime).toBe(false);
  });

  it('keeps a firm due when update_item checks an item and omits due', async () => {
    const firm = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'File the quarterly report',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
        due: '2026-12-18',
        dueFirm: true,
      },
    });
    expect(firm.status).toBe(201);

    const firmChecklist = await apiRequest<{ card: Card; checklist: Checklist }>(
      `/api/cards/${firm.data.card.id}/checklists`,
      {
        method: 'POST',
        token: alexToken,
        body: {
          title: 'Prep',
          items: [
            { text: 'Pull last quarter figures', due: '2026-12-08' },
            { text: 'Send the packet', due: '2026-12-26' },
          ],
        },
      },
    );
    expect(firmChecklist.status).toBe(201);
    expect(firmChecklist.data.card.due).toBe('2026-12-18');
    const figures = firmChecklist.data.checklist.items.find((entry) => entry.due === '2026-12-08')!;

    const checkedFirm = await apiRequest<{ card: Card; item: ChecklistItem }>(
      `/api/cards/${firm.data.card.id}/checklists/${firmChecklist.data.checklist.id}/items/${figures.id}`,
      {
        method: 'PATCH',
        token: alexToken,
        body: { checked: true },
      },
    );
    expect(checkedFirm.status).toBe(200);
    expect(checkedFirm.data.item.checked).toBe(true);
    expect(checkedFirm.data.item.due).toBe('2026-12-08');
    expect(checkedFirm.data.card.due).toBe('2026-12-18');
    expect(checkedFirm.data.card.dueFirm).toBe(true);
    expect(checkedFirm.data.card.dueHasTime).toBe(false);

    const explicit = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Book the cabin',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
        due: '2026-12-18',
        dueFirm: false,
      },
    });
    expect(explicit.status).toBe(201);
    const explicitChecklist = await apiRequest<{ card: Card; checklist: Checklist }>(
      `/api/cards/${explicit.data.card.id}/checklists`,
      {
        method: 'POST',
        token: alexToken,
        body: {
          title: 'Before leaving',
          items: [
            { text: 'Shut the water', due: '2026-12-08' },
            { text: 'Lock the shed', due: '2026-12-26' },
          ],
        },
      },
    );
    expect(explicitChecklist.status).toBe(201);
    const water = explicitChecklist.data.checklist.items.find(
      (entry) => entry.due === '2026-12-08',
    )!;
    const checkedExplicit = await apiRequest<{ card: Card; item: ChecklistItem }>(
      `/api/cards/${explicit.data.card.id}/checklists/${explicitChecklist.data.checklist.id}/items/${water.id}`,
      {
        method: 'PATCH',
        token: alexToken,
        body: { checked: true },
      },
    );
    expect(checkedExplicit.status).toBe(200);
    expect(checkedExplicit.data.item.due).toBe('2026-12-08');
    expect(checkedExplicit.data.card.due).toBe('2026-12-18');
    expect(checkedExplicit.data.card.dueFirm).toBe(false);
    expect(checkedExplicit.data.card.dueHasTime).toBe(false);
  });

  it('sets no, switches that item to yes, clears it, and rejects both marks', async () => {
    const created = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Saturday guests',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
        checklists: [
          {
            title: 'Coming',
            items: [{ text: 'Alex', due: '2026-12-05' }, { text: 'Pack water' }],
          },
        ],
      },
    });
    expect(created.status).toBe(201);
    const cardId = created.data.card.id;
    const checklist = created.data.card.checklists[0]!;
    const alex = checklist.items.find((item) => item.text === 'Alex')!;
    expect(alex.declined).toBe(false);
    expect(alex.due).toBe('2026-12-05');

    const markedNo = await apiRequest<{ item: ChecklistItem }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/${alex.id}`,
      { method: 'PATCH', token: alexToken, body: { declined: true } },
    );
    expect(markedNo.status).toBe(200);
    expect(markedNo.data.item).toMatchObject({
      checked: false,
      declined: true,
      due: '2026-12-05',
    });

    const legacyUncheck = await apiRequest<{ item: ChecklistItem }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/${alex.id}`,
      { method: 'PATCH', token: alexToken, body: { checked: false } },
    );
    expect(legacyUncheck.status).toBe(200);
    expect(legacyUncheck.data.item).toMatchObject({
      checked: false,
      declined: true,
      due: '2026-12-05',
    });

    const switched = await apiRequest<{ item: ChecklistItem }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/${alex.id}`,
      { method: 'PATCH', token: alexToken, body: { checked: true } },
    );
    expect(switched.status).toBe(200);
    expect(switched.data.item).toMatchObject({
      checked: true,
      declined: false,
      due: '2026-12-05',
    });

    const cleared = await apiRequest<{ item: ChecklistItem }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/${alex.id}`,
      { method: 'PATCH', token: alexToken, body: { checked: false, declined: false } },
    );
    expect(cleared.status).toBe(200);
    expect(cleared.data.item).toMatchObject({
      checked: false,
      declined: false,
      due: '2026-12-05',
    });

    const both = await apiRequest<ApiErrorBody>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/${alex.id}`,
      { method: 'PATCH', token: alexToken, body: { checked: true, declined: true } },
    );
    expect(both.status).toBe(400);
    expect(both.data.error.code).toBe('VALIDATION_ERROR');

    const hidden = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Private guests',
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
        checklists: [{ title: 'Coming', items: [{ text: 'Alex' }] }],
      },
    });
    expect(hidden.status).toBe(201);
    const hiddenChecklist = hidden.data.card.checklists[0]!;
    const hiddenItem = hiddenChecklist.items[0]!;
    const samPatch = await apiRequest<ApiErrorBody>(
      `/api/cards/${hidden.data.card.id}/checklists/${hiddenChecklist.id}/items/${hiddenItem.id}`,
      { method: 'PATCH', token: samToken, body: { declined: true } },
    );
    expect(samPatch.status).toBe(404);
  });

  it('clears priorityEscalatedNotifiedAt when a checklist sets the card due', async () => {
    const created = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Checklist due clears the escalation flag',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
        priorityScore: 30,
      },
    });
    expect(created.status).toBe(201);
    const notifiedAt = '2026-06-01T12:00:00.000Z';
    await db.collection('cards').doc(created.data.card.id).update({
      priorityEscalatedNotifiedAt: notifiedAt,
    });

    const checklist = await apiRequest<{ card: Card }>(
      `/api/cards/${created.data.card.id}/checklists`,
      {
        method: 'POST',
        token: alexToken,
        body: {
          title: 'Call',
          items: [{ text: 'Book the slot', due: '2026-12-20' }],
        },
      },
    );
    expect(checklist.status).toBe(201);
    expect(checklist.data.card.due).toBe('2026-12-20');
    expect(checklist.data.card.priorityBaseScore).toBe(30);
    expect(checklist.data.card.priorityEscalatedNotifiedAt).toBeNull();
    expect(
      (await db.collection('cards').doc(created.data.card.id).get()).data()
        ?.priorityEscalatedNotifiedAt,
    ).toBeNull();
  });

  it('positions checklist items on add, reorders via REST, enforces idempotency, and isolates visibility', async () => {
    const created = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Kitchen routine',
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
        checklists: [
          {
            title: 'Monthly maintenance',
            items: [{ text: 'Disposal' }, { text: 'Shower' }],
          },
        ],
      },
    });
    expect(created.status).toBe(201);
    const cardId = created.data.card.id;
    const checklist = created.data.card.checklists[0]!;
    const disposalId = checklist.items[0]!.id;
    const showerId = checklist.items[1]!.id;

    // position: 0
    const addTop = await apiRequest<{ card: Card; item: ChecklistItem }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items`,
      { method: 'POST', token: alexToken, body: { text: 'Sink trap', position: 0 } },
    );
    expect(addTop.status).toBe(201);
    expect(addTop.data.card.checklists[0]?.items.map((item) => item.text)).toEqual([
      'Sink trap',
      'Disposal',
      'Shower',
    ]);

    // afterItemId
    const addAfter = await apiRequest<{ card: Card; item: ChecklistItem }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items`,
      {
        method: 'POST',
        token: alexToken,
        body: { text: 'Washing machine: run a cleaning cycle', afterItemId: disposalId },
      },
    );
    expect(addAfter.status).toBe(201);
    expect(addAfter.data.card.checklists[0]?.items.map((item) => item.text)).toEqual([
      'Sink trap',
      'Disposal',
      'Washing machine: run a cleaning cycle',
      'Shower',
    ]);

    // beforeItemId
    const addBefore = await apiRequest<{ card: Card; item: ChecklistItem }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items`,
      {
        method: 'POST',
        token: alexToken,
        body: { text: 'Check caulking', beforeItemId: showerId },
      },
    );
    expect(addBefore.status).toBe(201);
    expect(addBefore.data.card.checklists[0]?.items.map((item) => item.text)).toEqual([
      'Sink trap',
      'Disposal',
      'Washing machine: run a cleaning cycle',
      'Check caulking',
      'Shower',
    ]);

    // Out-of-bounds position appends
    const addEnd = await apiRequest<{ card: Card; item: ChecklistItem }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items`,
      { method: 'POST', token: alexToken, body: { text: 'Vent hood filter', position: 99 } },
    );
    expect(addEnd.status).toBe(201);
    expect(addEnd.data.card.checklists[0]?.items.map((item) => item.text)).toEqual([
      'Sink trap',
      'Disposal',
      'Washing machine: run a cleaning cycle',
      'Check caulking',
      'Shower',
      'Vent hood filter',
    ]);

    // Unknown afterItemId -> 404
    const missingAnchor = await apiRequest<ApiErrorBody>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items`,
      {
        method: 'POST',
        token: alexToken,
        body: { text: 'Should fail', afterItemId: 'does-not-exist' },
      },
    );
    expect(missingAnchor.status).toBe(404);
    expect(missingAnchor.data.error.code).toBe('CHECKLIST_ITEM_NOT_FOUND');

    // Conflicting placement fields -> 400
    const conflict = await apiRequest<ApiErrorBody>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items`,
      {
        method: 'POST',
        token: alexToken,
        body: { text: 'Should fail', position: 0, afterItemId: disposalId },
      },
    );
    expect(conflict.status).toBe(400);
    expect(conflict.data.error.code).toBe('VALIDATION_ERROR');

    // Full itemIds permutation + Idempotency-Key replay
    const topId = addTop.data.item.id;
    const washerId = addAfter.data.item.id;
    const caulkId = addBefore.data.item.id;
    const ventId = addEnd.data.item.id;
    const reordered = [ventId, showerId, caulkId, washerId, disposalId, topId];

    const perm1 = await apiRequest<{ card: Card; checklist: Checklist }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/reorder`,
      {
        method: 'POST',
        token: alexToken,
        headers: { 'idempotency-key': 'rest-reorder-perm-1' },
        body: { itemIds: reordered },
      },
    );
    const perm2 = await apiRequest<{ card: Card; checklist: Checklist }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/reorder`,
      {
        method: 'POST',
        token: alexToken,
        headers: { 'idempotency-key': 'rest-reorder-perm-1' },
        body: { itemIds: reordered },
      },
    );
    expect(perm1.status).toBe(200);
    expect(perm2.status).toBe(200);
    expect(perm2.headers.get('x-idempotent-replay')).toBe('true');
    expect(perm1.data.checklist.items.map((item) => item.id)).toEqual(reordered);
    expect(perm2.data.card.updatedAt).toBe(perm1.data.card.updatedAt);

    // Single-item moves: position, afterItemId, beforeItemId
    const movedPos = await apiRequest<{ checklist: Checklist }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/reorder`,
      { method: 'POST', token: alexToken, body: { itemId: topId, position: 0 } },
    );
    expect(movedPos.status).toBe(200);
    expect(movedPos.data.checklist.items.map((item) => item.id)).toEqual([
      topId,
      ventId,
      showerId,
      caulkId,
      washerId,
      disposalId,
    ]);

    const movedAfter = await apiRequest<{ checklist: Checklist }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/reorder`,
      { method: 'POST', token: alexToken, body: { itemId: disposalId, afterItemId: topId } },
    );
    expect(movedAfter.status).toBe(200);
    expect(movedAfter.data.checklist.items.map((item) => item.id)).toEqual([
      topId,
      disposalId,
      ventId,
      showerId,
      caulkId,
      washerId,
    ]);

    const movedBefore = await apiRequest<{ checklist: Checklist }>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/reorder`,
      { method: 'POST', token: alexToken, body: { itemId: washerId, beforeItemId: showerId } },
    );
    expect(movedBefore.status).toBe(200);
    expect(movedBefore.data.checklist.items.map((item) => item.id)).toEqual([
      topId,
      disposalId,
      ventId,
      washerId,
      showerId,
      caulkId,
    ]);

    // Permutation validation error -> 400
    const badPerm = await apiRequest<ApiErrorBody>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/reorder`,
      { method: 'POST', token: alexToken, body: { itemIds: [topId, disposalId] } },
    );
    expect(badPerm.status).toBe(400);
    expect(badPerm.data.error.code).toBe('VALIDATION_ERROR');

    // Visibility isolation: Sam gets 404 on Alex's private card
    const samReorder = await apiRequest<ApiErrorBody>(
      `/api/cards/${cardId}/checklists/${checklist.id}/items/reorder`,
      { method: 'POST', token: samToken, body: { itemIds: reordered } },
    );
    expect(samReorder.status).toBe(404);
  });
});
