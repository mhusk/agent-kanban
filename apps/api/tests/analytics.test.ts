import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  ActivitySchema,
  CardSchema,
  resolveAnalyticsWeekKey,
  type Activity,
  type Card,
  type WeeklyAnalyticsResponse,
} from '@agent-kanban/shared';
import { seedEmulator } from '../../../scripts/seed-emulator.js';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const REGION = 'us-central1';
const FUNCTIONS_HOST = process.env.FUNCTIONS_EMULATOR_HOST ?? '127.0.0.1:5001';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = `http://${FUNCTIONS_HOST}/${PROJECT_ID}/${REGION}/api`;
const TAG = 'analytics-fixture';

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

async function apiRequest<T>(path: string, token?: string): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function connectMcpClient(token: string): Promise<Client> {
  const client = new Client({ name: 'analytics-test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

function parseToolText<T>(result: unknown): T {
  const res = result as { content: Array<{ text?: string }>; isError?: boolean };
  expect(res.isError).not.toBe(true);
  return JSON.parse(res.content[0]?.text ?? '') as T;
}

function buildCard(
  overrides: Partial<Card> &
    Pick<Card, 'id' | 'title' | 'status' | 'assignedUserIds' | 'visibleToUserIds'>,
): Card {
  const nowIso = new Date().toISOString();
  return CardSchema.parse({
    description: '',
    awareUserIds: [],
    tags: [TAG],
    priorityScore: null,
    priorityReason: null,
    due: null,
    dueFirm: false,
    dueHasTime: false,
    recurrence: null,
    links: [],
    checklists: [],
    commentCount: 0,
    archived: false,
    enteredStatusAt: nowIso,
    lastTouchedAt: nowIso,
    createdBy: overrides.assignedUserIds[0] ?? 'user-alex',
    createdAt: nowIso,
    updatedAt: nowIso,
    searchTokens: [],
    trelloUrl: null,
    trelloShortLink: null,
    dueSoonNotifiedAt: null,
    overdueNotifiedAt: null,
    ...overrides,
  });
}

function buildActivity(
  overrides: Partial<Activity> &
    Pick<Activity, 'id' | 'cardId' | 'action' | 'createdAt' | 'visibleToUserIds'>,
): Activity {
  return ActivitySchema.parse({
    actorType: 'human',
    actorId: 'user-alex',
    ...overrides,
  });
}

function comparable(report: WeeklyAnalyticsResponse) {
  const { generatedAt: _generatedAt, ...rest } = report;
  return rest;
}

describe('Weekly analytics REST & MCP (Emulator)', () => {
  let db: Firestore;
  let alexToken: string;
  let samToken: string;
  let timezone = 'UTC';

  beforeAll(async () => {
    db = getTestFirestore();
    await clearFirestoreEmulator();
    await seedEmulator(db);
    alexToken = await getAuthToken('alex');
    samToken = await getAuthToken('sam');

    const probe = await apiRequest<WeeklyAnalyticsResponse>(
      '/api/analytics/weekly?weeks=1',
      alexToken,
    );
    expect(probe.status).toBe(200);
    timezone = probe.data.timezone;

    const now = Date.now();
    const hoursAgo = (hours: number) => new Date(now - hours * 60 * 60 * 1000).toISOString();
    const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();
    const sameHour = hoursAgo(1);
    const doing = buildCard({
      id: 'card-analytics-doing',
      title: 'Fix the leak',
      status: 'doing',
      assignedUserIds: ['user-alex'],
      visibleToUserIds: ['user-alex', 'user-sam'],
      enteredStatusAt: daysAgo(10),
      lastTouchedAt: daysAgo(10),
    });
    const snoozed = buildCard({
      id: 'card-analytics-snoozed',
      title: 'Snoozed leak',
      status: 'doing',
      assignedUserIds: ['user-alex'],
      visibleToUserIds: ['user-alex'],
      enteredStatusAt: daysAgo(12),
      deferUntil: hoursAgo(-48),
    });
    const blocked = buildCard({
      id: 'card-analytics-blocked',
      title: 'Waiting on a part',
      status: 'blocked',
      assignedUserIds: ['user-alex'],
      visibleToUserIds: ['user-alex'],
      enteredStatusAt: daysAgo(12),
      followUpAt: hoursAgo(-48),
    });
    const oneOff = buildCard({
      id: 'card-analytics-once',
      title: 'Paint the fence',
      status: 'done',
      assignedUserIds: ['user-alex'],
      visibleToUserIds: ['user-alex', 'user-sam'],
    });
    const recurring = buildCard({
      id: 'card-analytics-repeat',
      title: 'Take out recycling',
      status: 'todo',
      assignedUserIds: ['user-alex'],
      visibleToUserIds: ['user-alex'],
      recurrence: { type: 'interval_after_completion', every: 7, unit: 'days' },
    });
    const archived = buildCard({
      id: 'card-analytics-archived',
      title: 'Old filter change',
      status: 'done',
      archived: true,
      assignedUserIds: ['user-alex'],
      visibleToUserIds: ['user-alex'],
    });
    const lastWeek = buildCard({
      id: 'card-analytics-last-week',
      title: 'Earlier repair',
      status: 'done',
      assignedUserIds: ['user-alex'],
      visibleToUserIds: ['user-alex'],
    });
    const samOnly = buildCard({
      id: 'card-analytics-sam',
      title: 'Sam private chore',
      status: 'done',
      assignedUserIds: ['user-sam'],
      visibleToUserIds: ['user-sam'],
      createdBy: 'user-sam',
    });
    const samAssigned = buildCard({
      id: 'card-analytics-sam-assigned',
      title: 'Sam assigned chore',
      status: 'done',
      assignedUserIds: ['user-sam'],
      visibleToUserIds: ['user-alex', 'user-sam'],
    });

    const cards = [
      doing,
      snoozed,
      blocked,
      oneOff,
      recurring,
      archived,
      lastWeek,
      samOnly,
      samAssigned,
    ];
    const activities = [
      buildActivity({
        id: 'act-analytics-once-a',
        cardId: oneOff.id,
        action: 'card.completed',
        createdAt: hoursAgo(2),
        visibleToUserIds: ['user-alex', 'user-sam'],
      }),
      buildActivity({
        id: 'act-analytics-once-b',
        cardId: oneOff.id,
        action: 'card.status_changed',
        createdAt: hoursAgo(1),
        visibleToUserIds: ['user-alex', 'user-sam'],
        diff: { status: { from: 'todo', to: 'done' } },
      }),
      buildActivity({
        id: 'act-analytics-once-hidden',
        cardId: oneOff.id,
        action: 'card.completed',
        createdAt: hoursAgo(0.5),
        visibleToUserIds: ['user-sam'],
        actorId: 'user-sam',
      }),
      buildActivity({
        id: 'act-analytics-repeat-a',
        cardId: recurring.id,
        action: 'card.completed',
        createdAt: hoursAgo(4),
        visibleToUserIds: ['user-alex'],
      }),
      buildActivity({
        id: 'act-analytics-repeat-b',
        cardId: recurring.id,
        action: 'card.completed',
        createdAt: hoursAgo(0.25),
        visibleToUserIds: ['user-alex'],
      }),
      buildActivity({
        id: 'act-analytics-archived',
        cardId: archived.id,
        action: 'card.completed',
        createdAt: hoursAgo(5),
        visibleToUserIds: ['user-alex'],
      }),
      buildActivity({
        id: 'act-analytics-last-week',
        cardId: lastWeek.id,
        action: 'card.completed',
        createdAt: daysAgo(10),
        visibleToUserIds: ['user-alex'],
      }),
      buildActivity({
        id: 'act-analytics-sam',
        cardId: samOnly.id,
        action: 'card.completed',
        createdAt: sameHour,
        visibleToUserIds: ['user-sam'],
        actorId: 'user-sam',
      }),
      buildActivity({
        id: 'act-analytics-sam-assigned',
        cardId: samAssigned.id,
        action: 'card.completed',
        createdAt: sameHour,
        visibleToUserIds: ['user-alex', 'user-sam'],
        actorId: 'user-sam',
      }),
    ];

    const batch = db.batch();
    for (const card of cards) {
      batch.set(db.collection('cards').doc(card.id), card);
    }
    for (const entry of activities) {
      batch.set(db.collection('activity').doc(entry.id), entry);
    }
    await batch.commit();
  });

  it('requires authentication', async () => {
    const res = await apiRequest<{ error: { code: string } }>('/api/analytics/weekly');
    expect(res.status).toBe(401);
    expect(res.data.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects a Monday outside the requested window', async () => {
    const res = await apiRequest<{ error: { code: string; message: string } }>(
      '/api/analytics/weekly?weeks=1&weekStart=2020-01-06',
      alexToken,
    );
    expect(res.status).toBe(400);
    expect(res.data.error.code).toBe('VALIDATION_ERROR');
  });

  it('isolates visibility, counts recurring completions, and keeps archived history', async () => {
    const res = await apiRequest<WeeklyAnalyticsResponse>(
      `/api/analytics/weekly?weeks=8&tag=${TAG}`,
      alexToken,
    );
    expect(res.status).toBe(200);
    const report = res.data;
    expect(report.timezone).toBe(timezone);
    expect(report.filters.tag).toBe(TAG);
    expect(
      report.completedCards.map((card) => [card.id, card.occurrenceCount, card.recurring]),
    ).toEqual([
      ['card-analytics-repeat', 2, true],
      ['card-analytics-sam-assigned', 1, false],
      ['card-analytics-once', 1, false],
      ['card-analytics-archived', 1, false],
    ]);
    expect(report.completedCards.map((card) => card.id)).not.toContain('card-analytics-sam');
    expect(report.completedCards.map((card) => card.id)).not.toContain('card-analytics-last-week');
    expect(report.staleCards.map((card) => card.id)).toEqual(['card-analytics-doing']);
    expect(report.staleCards.map((card) => card.id)).not.toContain('card-analytics-snoozed');
    expect(report.staleCards.map((card) => card.id)).not.toContain('card-analytics-blocked');
    expect(report.wip).toMatchObject({
      todo: { count: 1 },
      doing: { count: 1 },
      blocked: { count: 1 },
      snoozed: 1,
    });

    const lastWeekKey = resolveAnalyticsWeekKey(
      new Date(Date.now() - 10 * 86_400_000).toISOString(),
      timezone,
    );
    const lastWeekBucket = report.trend.find((bucket) => bucket.weekStart === lastWeekKey);
    expect(lastWeekBucket?.oneOffCompleted).toBe(1);

    const current = report.trend.find((bucket) => bucket.weekStart === report.selectedWeekStart);
    expect(current).toMatchObject({
      oneOffCompleted: 3,
      recurringCompleted: 2,
      totalCompleted: 5,
    });

    const sam = await apiRequest<WeeklyAnalyticsResponse>(
      `/api/analytics/weekly?weeks=8&tag=${TAG}`,
      samToken,
    );
    expect(sam.status).toBe(200);
    expect(sam.data.completedCards.map((card) => [card.id, card.occurrenceCount])).toEqual([
      ['card-analytics-sam', 1],
      ['card-analytics-sam-assigned', 1],
      ['card-analytics-once', 1],
    ]);
    expect(sam.data.completedCards.map((card) => card.id)).not.toContain('card-analytics-repeat');
    expect(sam.data.completedCards.map((card) => card.id)).not.toContain('card-analytics-archived');
    expect(sam.data.staleCards.map((card) => card.id)).toEqual(['card-analytics-doing']);
  });

  it('applies the person filter and matches MCP output to REST', async () => {
    const path = `/api/analytics/weekly?weeks=8&tag=${TAG}&assignedTo=me`;
    const rest = await apiRequest<WeeklyAnalyticsResponse>(path, alexToken);
    expect(rest.status).toBe(200);
    expect(rest.data.filters.assignedTo).toBe('user-alex');
    expect(rest.data.completedCards.map((card) => card.id)).not.toContain(
      'card-analytics-sam-assigned',
    );
    expect(rest.data.completedCards.map((card) => card.id)).toContain('card-analytics-repeat');

    const client = await connectMcpClient(alexToken);
    const tool = await client.callTool({
      name: 'get_weekly_analytics',
      arguments: { weeks: 8, tag: TAG, assignedTo: 'me' },
    });
    const mcp = parseToolText<WeeklyAnalyticsResponse>(tool);
    expect(comparable(mcp)).toEqual(comparable(rest.data));
    await client.close();
  });
});
