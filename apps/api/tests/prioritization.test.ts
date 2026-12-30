import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  computeEffectivePriority,
  type Activity,
  type AgentConnection,
  type PublicCard as Card,
  type Comment,
  type User,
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
  };
}

interface SnapshotPayload {
  generatedAt: string;
  timezone: string;
  ownerUserId: string;
  users: User[];
  counts: {
    todo: number;
    doing: number;
    blocked: number;
    done: number;
    open: number;
  };
  cards: Array<
    Card & {
      isOverdue: boolean;
      isDueSoon: boolean;
      checklistCounts: { checked: number; total: number };
      linkCount: number;
      latestComment: Comment | null;
    }
  >;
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

describe('Bulk priority/field updates, smart queries & workspace snapshot (Emulator)', () => {
  let db: Firestore;
  let alexToken: string;
  let samToken: string;
  let samApiKey: string;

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
        token: samToken,
        body: { platform: 'Automation Bot' },
      },
    );
    expect(connRes.status).toBe(201);
    samApiKey = connRes.data.apiKey;
  });

  it('runs a full Chief of Staff pass: snapshot -> bulk priorities -> idempotent replay -> bulk card update -> smart queries -> atomic visibility rejection', async () => {
    // Seed an Alex-only private card that Sam's agent must never see or mutate
    const alexPrivate = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Alex secret private note',
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
      },
    });
    expect(alexPrivate.status).toBe(201);
    const privateCardId = alexPrivate.data.card.id;

    // Seed a comment on card-seed-1 so snapshot returns latestComment
    const commentRes = await apiRequest<{ comment: Comment }>('/api/cards/card-seed-1/comments', {
      method: 'POST',
      token: alexToken,
      body: { text: 'Waiting on callback @sam' },
    });
    expect(commentRes.status).toBe(201);

    // Seed an overdue card and a stale in-todo card visible to Sam
    const pastDueIso = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const overdueRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: samToken,
      body: {
        title: 'Submit quarterly water meter reading',
        due: pastDueIso,
        dueFirm: true,
        dueHasTime: false,
        tags: ['utilities'],
      },
    });
    expect(overdueRes.status).toBe(201);
    const overdueCardId = overdueRes.data.card.id;

    const staleRes = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: samToken,
      body: {
        title: 'Sort attic storage boxes',
        tags: ['home'],
      },
    });
    expect(staleRes.status).toBe(201);
    const staleCardId = staleRes.data.card.id;
    const twentyDaysAgoIso = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
    await db.collection('cards').doc(staleCardId).update({
      enteredStatusAt: twentyDaysAgoIso,
    });

    // 1. Chief of Staff fetches GET /api/workspace/snapshot via API key
    const snapshot = await apiRequest<SnapshotPayload>('/api/workspace/snapshot', {
      token: samApiKey,
      headers: { 'X-Agent-Name': 'Chief of Staff' },
    });
    expect(snapshot.status).toBe(200);
    expect(snapshot.data.ownerUserId).toBe('user-sam');
    expect(snapshot.data.users.length).toBeGreaterThanOrEqual(2);
    expect(snapshot.data.counts.done).toBeGreaterThanOrEqual(1);
    expect(snapshot.data.counts.open).toBe(snapshot.data.cards.length);
    // Private card excluded
    expect(snapshot.data.cards.some((c) => c.id === privateCardId)).toBe(false);
    // Done card excluded from open cards list
    expect(snapshot.data.cards.some((c) => c.status === 'done')).toBe(false);

    const seed1Snap = snapshot.data.cards.find((c) => c.id === 'card-seed-1');
    expect(seed1Snap?.priorityBaseScore).toBe(90);
    expect(seed1Snap?.priorityScore).toBe(100);
    expect(seed1Snap?.checklistCounts).toEqual({ checked: 1, total: 2 });
    expect(seed1Snap?.isDueSoon).toBe(true);
    expect(seed1Snap?.latestComment?.text).toBe('Waiting on callback @sam');

    const overdueSnap = snapshot.data.cards.find((c) => c.id === overdueCardId);
    expect(overdueSnap?.isOverdue).toBe(true);

    // 2. Chief of Staff runs PATCH /api/cards/bulk with priority fields + Idempotency-Key + note
    const prioIdemKey = 'cos-prio-run-001';
    const prioRes = await apiRequest<{ cards: Card[] }>('/api/cards/bulk', {
      method: 'PATCH',
      token: samApiKey,
      headers: {
        'X-Agent-Name': 'Chief of Staff',
        'Idempotency-Key': prioIdemKey,
      },
      body: {
        updates: [
          {
            cardId: 'card-seed-2',
            priorityScore: 99,
            priorityReason: 'Elevated to top priority for morning run',
          },
          {
            cardId: 'card-seed-1',
            priorityScore: 40,
            priorityReason: 'Deferred until afternoon callback',
          },
        ],
        note: 'Morning reprioritization pass',
      },
    });
    expect(prioRes.status).toBe(200);
    expect(prioRes.headers.get('x-idempotent-replay')).toBeNull();

    // Floor-echo protection: echoing back the escalated effective score (100) for card-seed-1
    // does not raise its stored priorityBaseScore (40).
    const echoRes = await apiRequest<{ cards: Card[] }>('/api/cards/bulk', {
      method: 'PATCH',
      token: samApiKey,
      headers: {
        'X-Agent-Name': 'Chief of Staff',
      },
      body: {
        updates: [
          {
            cardId: 'card-seed-1',
            priorityScore: 100,
          },
        ],
      },
    });
    expect(echoRes.status).toBe(200);
    expect(echoRes.data.cards[0]!.priorityBaseScore).toBe(40);
    expect(echoRes.data.cards[0]!.priorityScore).toBe(100);

    // GET /api/cards?status=todo reflects new ranking
    const todoList = await apiRequest<{ cards: Card[] }>('/api/cards?status=todo', {
      token: samToken,
    });
    expect(todoList.status).toBe(200);
    const todoIds = todoList.data.cards.map((c) => c.id);
    const seed1 = todoList.data.cards.find((card) => card.id === 'card-seed-1');
    const seed2 = todoList.data.cards.find((card) => card.id === 'card-seed-2');
    expect(seed1?.priorityBaseScore).toBe(40);
    expect(seed2?.priorityBaseScore).toBe(99);
    expect(seed1?.priorityScore).toBe(100);
    expect(todoIds.indexOf('card-seed-1')).toBeLessThan(todoIds.indexOf('card-seed-2'));

    // Replaying Idempotency-Key returns X-Idempotent-Replay: true and creates zero extra activity
    const actBeforeReplay = await apiRequest<{ activity: Activity[] }>(
      '/api/cards/card-seed-2/activity',
      { token: samToken },
    );
    const replayPrio = await apiRequest<{ cards: Card[] }>('/api/cards/bulk', {
      method: 'PATCH',
      token: samApiKey,
      headers: {
        'X-Agent-Name': 'Chief of Staff',
        'Idempotency-Key': prioIdemKey,
      },
      body: {
        updates: [{ cardId: 'card-seed-2', priorityScore: 10 }],
      },
    });
    expect(replayPrio.status).toBe(200);
    expect(replayPrio.headers.get('x-idempotent-replay')).toBe('true');
    expect(replayPrio.data.cards[0]!.priorityBaseScore).toBe(99);
    expect(replayPrio.data.cards[0]!.priorityScore).toBe(
      computeEffectivePriority({
        priorityScore: 99,
        due: replayPrio.data.cards[0]!.due,
        dueFirm: replayPrio.data.cards[0]!.dueFirm,
        dueHasTime: replayPrio.data.cards[0]!.dueHasTime,
        priorityEscalation: replayPrio.data.cards[0]!.priorityEscalation,
        status: replayPrio.data.cards[0]!.status,
        archived: replayPrio.data.cards[0]!.archived,
        now: new Date(),
        timeZone: 'UTC',
      }).priorityScore,
    );

    const actAfterReplay = await apiRequest<{ activity: Activity[] }>(
      '/api/cards/card-seed-2/activity',
      { token: samToken },
    );
    expect(actAfterReplay.data.activity.length).toBe(actBeforeReplay.data.activity.length);
    const prioEntry = actAfterReplay.data.activity.find(
      (a) => a.action === 'card.updated' && a.note === 'Morning reprioritization pass',
    );
    expect(prioEntry?.actorType).toBe('agent');
    expect(prioEntry?.agentName).toBe('Chief of Staff');
    expect(prioEntry?.diff?.priorityScore).toMatchObject({ to: 99 });
    expect(prioEntry?.diff?.priorityReason).toMatchObject({
      to: 'Elevated to top priority for morning run',
    });

    // 3. Atomic rejection: bulk payload containing an invisible card ID fails with 404 & leaves visible cards unchanged
    const atomicFailPrio = await apiRequest<ApiErrorBody>('/api/cards/bulk', {
      method: 'PATCH',
      token: samApiKey,
      body: {
        updates: [
          { cardId: 'card-seed-2', priorityScore: 1, priorityReason: 'Should roll back' },
          { cardId: privateCardId, priorityScore: 50, priorityReason: 'Unauthorized' },
        ],
      },
    });
    expect(atomicFailPrio.status).toBe(404);

    const verifyUnchanged = await apiRequest<{ card: Card }>('/api/cards/card-seed-2', {
      token: samToken,
    });
    expect(verifyUnchanged.data.card.priorityBaseScore).toBe(99);
    expect(verifyUnchanged.data.card.priorityScore).toBe(
      computeEffectivePriority({
        priorityScore: 99,
        due: verifyUnchanged.data.card.due,
        dueFirm: verifyUnchanged.data.card.dueFirm,
        dueHasTime: verifyUnchanged.data.card.dueHasTime,
        priorityEscalation: verifyUnchanged.data.card.priorityEscalation,
        status: verifyUnchanged.data.card.status,
        archived: verifyUnchanged.data.card.archived,
        now: new Date(),
        timeZone: 'UTC',
      }).priorityScore,
    );

    // 4. Bulk card update (status, addTags/removeTags, due) + atomic rejection
    const bulkFail = await apiRequest<ApiErrorBody>('/api/cards/bulk', {
      method: 'PATCH',
      token: samApiKey,
      body: {
        updates: [
          { cardId: staleCardId, addTags: ['should-not-apply'] },
          { cardId: privateCardId, status: 'done' },
        ],
      },
    });
    expect(bulkFail.status).toBe(404);

    const bulkOk = await apiRequest<{ cards: Card[] }>('/api/cards/bulk', {
      method: 'PATCH',
      token: samApiKey,
      headers: {
        'X-Agent-Name': 'Chief of Staff',
        'Idempotency-Key': 'cos-bulk-001',
      },
      body: {
        updates: [
          {
            cardId: staleCardId,
            addTags: ['declutter'],
            removeTags: ['home'],
          },
        ],
        note: 'Retagged during backlog triage',
      },
    });
    expect(bulkOk.status).toBe(200);
    expect(bulkOk.data.cards[0]!.tags).toEqual(['declutter']);

    // 5. Removed redundant endpoints return 404; bounded alternatives remain active
    const removedSmart = await apiRequest<ApiErrorBody>(
      '/api/cards/smart?query=overdue_or_due_within_days&days=3',
      { token: samApiKey },
    );
    expect(removedSmart.status).toBe(404);

    const removedPriorities = await apiRequest<ApiErrorBody>('/api/cards/priorities', {
      method: 'PATCH',
      token: samApiKey,
      body: {},
    });
    expect(removedPriorities.status).toBe(404);

    const dueBefore = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const dueWithin3 = await apiRequest<{ cards: Card[] }>(
      `/api/cards?dueBefore=${encodeURIComponent(dueBefore)}`,
      { token: samApiKey },
    );
    expect(dueWithin3.status).toBe(200);
    const dueIds = dueWithin3.data.cards.map((c) => c.id);
    expect(dueIds).toContain(overdueCardId);
    expect(dueIds).toContain('card-seed-1');
    expect(dueIds).not.toContain(privateCardId);

    await db.collection('cards').doc(staleCardId).update({
      enteredStatusAt: twentyDaysAgoIso,
      lastTouchedAt: twentyDaysAgoIso,
    });

    const weeklyAnalytics = await apiRequest<{
      staleCards: Array<{ id: string }>;
    }>('/api/analytics/weekly?todoStaleDays=14', {
      token: samApiKey,
    });
    expect(weeklyAnalytics.status).toBe(200);
    const staleIds = weeklyAnalytics.data.staleCards.map((c) => c.id);
    expect(staleIds).toContain(staleCardId);
    expect(staleIds).not.toContain('card-seed-1');
  });

  it('persists sortOrder across priority rescores and returns 404 for an unauthorized card id', async () => {
    const created = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: samToken,
      body: { title: 'Manual order task', status: 'doing', sortOrder: 2000 },
    });
    expect(created.status).toBe(201);
    expect(created.data.card.sortOrder).toBe(2000);

    const moved = await apiRequest<{ cards: Card[] }>('/api/cards/bulk', {
      method: 'PATCH',
      token: samToken,
      body: { updates: [{ cardId: created.data.card.id, sortOrder: 1500 }] },
    });
    expect(moved.status).toBe(200);
    expect(moved.data.cards[0]!.sortOrder).toBe(1500);

    const rescored = await apiRequest<{ cards: Card[] }>('/api/cards/bulk', {
      method: 'PATCH',
      token: samToken,
      body: {
        updates: [
          {
            cardId: created.data.card.id,
            priorityScore: 70,
            priorityReason: 'Still manually placed',
          },
        ],
      },
    });
    expect(rescored.status).toBe(200);
    expect(rescored.data.cards[0]!.priorityScore).toBe(70);
    expect(rescored.data.cards[0]!.sortOrder).toBe(1500);

    const statusReset = await apiRequest<{ card: Card }>(
      `/api/cards/${created.data.card.id}/status`,
      {
        method: 'POST',
        token: samToken,
        body: { status: 'blocked' },
      },
    );
    expect(statusReset.status).toBe(200);
    expect(statusReset.data.card.status).toBe('blocked');
    expect(statusReset.data.card.sortOrder).toBeNull();

    const alexPrivate = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Alex only order',
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
        sortOrder: 1000,
      },
    });
    expect(alexPrivate.status).toBe(201);
    const hidden = await apiRequest<ApiErrorBody>('/api/cards/bulk', {
      method: 'PATCH',
      token: samToken,
      body: { updates: [{ cardId: alexPrivate.data.card.id, sortOrder: 5 }] },
    });
    expect(hidden.status).toBe(404);
    const stillPrivate = await apiRequest<{ card: Card }>(
      `/api/cards/${alexPrivate.data.card.id}`,
      {
        token: alexToken,
      },
    );
    expect(stillPrivate.data.card.sortOrder).toBe(1000);
  });
});
