import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Activity, AgentConnection, PublicCard as Card, Shipment } from '@agent-kanban/shared';
import { seedEmulator } from '../../../scripts/seed-emulator.js';

const PROJECT_ID = process.env.GCLOUD_PROJECT ?? 'demo-agent-kanban';
const REGION = 'us-central1';
const FUNCTIONS_HOST = process.env.FUNCTIONS_EMULATOR_HOST ?? '127.0.0.1:5001';
const FIRESTORE_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080';
const BASE_URL = `http://${FUNCTIONS_HOST}/${PROJECT_ID}/${REGION}/api`;
const UPS_TRACKING = '1Z999AA10123456784';

interface ApiErrorBody {
  error: {
    code: string;
    message: string;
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
): Promise<{ status: number; data: T }> {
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
  return { status: res.status, data };
}

async function connectMcpClient(token: string, agentName: string): Promise<Client> {
  const client = new Client({ name: 'shipment-test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), {
    requestInit: {
      headers: {
        authorization: `Bearer ${token}`,
        'x-agent-name': agentName,
      },
    },
  });
  await client.connect(transport);
  return client;
}

function parseToolText<T>(result: unknown): T {
  const res = result as { content: Array<{ type: string; text?: string }>; isError?: boolean };
  if (res.isError) {
    throw new Error(res.content[0]?.text ?? 'MCP tool failed');
  }
  return JSON.parse(res.content[0]?.text ?? '') as T;
}

describe('Card shipments (Emulator)', () => {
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

  it('adds and removes shipments, writes activity, and keeps them on full card reads', async () => {
    const legacySnap = await db.collection('cards').doc('card-seed-1').get();
    const legacyData = legacySnap.data();
    expect(legacyData).toBeDefined();
    delete legacyData!.shipments;
    await db.collection('cards').doc('card-seed-1').set(legacyData!);

    const seeded = await apiRequest<{ card: Card }>('/api/cards/card-seed-1', { token: alexToken });
    expect(seeded.status).toBe(200);
    expect(seeded.data.card.shipments).toEqual([]);

    const created = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: {
        title: 'Track keplerparcel monitor',
        assignedUserIds: ['user-alex'],
      },
    });
    expect(created.status).toBe(201);
    const cardId = created.data.card.id;
    expect(created.data.card.shipments).toEqual([]);

    const added = await apiRequest<{ card: Card; shipment: Shipment }>(
      `/api/cards/${cardId}/shipments`,
      {
        method: 'POST',
        token: alexToken,
        body: {
          trackingNumber: '  1z999aa10123456784  ',
          label: 'Monitor',
          note: 'Shipping email',
        },
      },
    );
    expect(added.status).toBe(201);
    expect(added.data.shipment).toMatchObject({
      trackingNumber: UPS_TRACKING,
      carrier: 'ups',
      label: 'Monitor',
      followEta: false,
      onDelivered: 'note',
      status: 'pending',
      estimatedDelivery: null,
      lastEvent: null,
      lastCheckedAt: null,
      addedBy: null,
    });
    expect(added.data.card.shipments).toEqual([added.data.shipment]);

    const duplicate = await apiRequest<ApiErrorBody>(`/api/cards/${cardId}/shipments`, {
      method: 'POST',
      token: alexToken,
      body: { trackingNumber: UPS_TRACKING.toLowerCase() },
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.data.error.code).toBe('DUPLICATE_SHIPMENT');

    const tba = await apiRequest<ApiErrorBody>(`/api/cards/${cardId}/shipments`, {
      method: 'POST',
      token: alexToken,
      body: { trackingNumber: 'TBA123456789012' },
    });
    expect(tba.status).toBe(400);
    expect(tba.data.error.message).toBe('Invalid shipment payload');

    const hidden = await apiRequest<ApiErrorBody>(`/api/cards/${cardId}/shipments`, {
      method: 'POST',
      token: samToken,
      body: { trackingNumber: '123456789012' },
    });
    expect(hidden.status).toBe(404);
    expect(hidden.data.error.code).toBe('CARD_NOT_FOUND');

    const explicit = await apiRequest<{ card: Card }>(`/api/cards/${cardId}/shipments`, {
      method: 'POST',
      token: alexToken,
      body: {
        trackingNumber: '9400111899223344556677',
        carrier: null,
        followEta: true,
        onDelivered: 'complete',
        status: 'in_transit',
        estimatedDelivery: '2026-06-02',
        lastEvent: 'In transit',
      },
    });
    expect(explicit.status).toBe(201);
    expect(explicit.data.card.shipments[1]).toMatchObject({
      trackingNumber: '9400111899223344556677',
      carrier: null,
      followEta: true,
      onDelivered: 'complete',
      status: 'in_transit',
      estimatedDelivery: '2026-06-02',
      lastEvent: 'In transit',
    });

    const renamed = await apiRequest<{ card: Card }>(`/api/cards/${cardId}`, {
      method: 'PATCH',
      token: alexToken,
      body: { title: 'Track keplerparcel monitor delivery' },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.data.card.shipments).toHaveLength(2);

    const fetched = await apiRequest<{ card: Card }>(`/api/cards/${cardId}`, { token: alexToken });
    expect(fetched.data.card.shipments.map((item) => item.trackingNumber)).toEqual([
      UPS_TRACKING,
      '9400111899223344556677',
    ]);

    const search = await apiRequest<{ cards: Card[] }>('/api/cards/search?q=keplerparcel', {
      token: alexToken,
    });
    expect(search.status).toBe(200);
    expect(search.data.cards.find((card) => card.id === cardId)?.shipments).toHaveLength(2);

    const fullList = await apiRequest<{ cards: Card[] }>('/api/cards?view=full', {
      token: alexToken,
    });
    expect(fullList.data.cards.find((card) => card.id === cardId)?.shipments).toHaveLength(2);

    const compactList = await apiRequest<{ cards: Array<Record<string, unknown>> }>(
      '/api/cards?view=compact',
      { token: alexToken },
    );
    const compactRow = compactList.data.cards.find((card) => card.id === cardId);
    expect(compactRow).toBeDefined();
    expect(compactRow).not.toHaveProperty('shipments');

    const removed = await apiRequest<{ card: Card }>(
      `/api/cards/${cardId}/shipments/${UPS_TRACKING}`,
      {
        method: 'DELETE',
        token: alexToken,
        body: { note: 'Wrong package' },
      },
    );
    expect(removed.status).toBe(200);
    expect(removed.data.card.shipments.map((item) => item.trackingNumber)).toEqual([
      '9400111899223344556677',
    ]);

    const missing = await apiRequest<ApiErrorBody>(
      `/api/cards/${cardId}/shipments/${UPS_TRACKING}`,
      {
        method: 'DELETE',
        token: alexToken,
      },
    );
    expect(missing.status).toBe(404);
    expect(missing.data.error.code).toBe('SHIPMENT_NOT_FOUND');

    const hiddenRemove = await apiRequest<ApiErrorBody>(
      `/api/cards/${cardId}/shipments/9400111899223344556677`,
      {
        method: 'DELETE',
        token: samToken,
      },
    );
    expect(hiddenRemove.status).toBe(404);
    expect(hiddenRemove.data.error.code).toBe('CARD_NOT_FOUND');

    const activityRes = await apiRequest<{ activity: Activity[] }>(
      `/api/cards/${cardId}/activity`,
      {
        token: alexToken,
      },
    );
    const actions = activityRes.data.activity.map((entry) => entry.action);
    expect(actions).toContain('card.shipment_added');
    expect(actions).toContain('card.shipment_removed');
    const addedEntry = activityRes.data.activity.find(
      (entry) => entry.action === 'card.shipment_added' && entry.note === 'Shipping email',
    );
    expect(addedEntry?.diff.shipment).toMatchObject({
      to: {
        trackingNumber: UPS_TRACKING,
        label: 'Monitor',
      },
    });
    expect(
      activityRes.data.activity.find((entry) => entry.action === 'card.shipment_removed')?.note,
    ).toBe('Wrong package');
  });

  it('rejects an 11th shipment', async () => {
    const created = await apiRequest<{ card: Card }>('/api/cards', {
      method: 'POST',
      token: alexToken,
      body: { title: 'Many packages', assignedUserIds: ['user-alex'] },
    });
    expect(created.status).toBe(201);
    const cardId = created.data.card.id;

    for (let index = 1; index <= 10; index += 1) {
      const added = await apiRequest<{ card: Card }>(`/api/cards/${cardId}/shipments`, {
        method: 'POST',
        token: alexToken,
        body: { trackingNumber: `PKG-${index}`, carrier: 'other' },
      });
      expect(added.status).toBe(201);
    }

    const overflow = await apiRequest<ApiErrorBody>(`/api/cards/${cardId}/shipments`, {
      method: 'POST',
      token: alexToken,
      body: { trackingNumber: 'PKG-11', carrier: 'other' },
    });
    expect(overflow.status).toBe(400);
    expect(overflow.data.error.message).toBe('A card can track at most 10 shipments');
  });

  it('adds a shipment through MCP and stamps the agent name without emitting an event', async () => {
    const connRes = await fetch(`${BASE_URL}/api/agent-connections`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${alexToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ platform: 'MCP Bot' }),
    });
    expect(connRes.status).toBe(201);
    const connData = (await connRes.json()) as { connection: AgentConnection; apiKey: string };
    const client = await connectMcpClient(connData.apiKey, 'Parcel Bot');

    const created = await client.callTool({
      name: 'create_card',
      arguments: {
        title: 'MCP keplerparcel lamp',
        assignedUserIds: ['user-alex'],
      },
    });
    const card = parseToolText<{ card: Card }>(created).card;
    expect(card.shipments).toEqual([]);

    const added = await client.callTool({
      name: 'manage_card_shipment',
      arguments: {
        action: 'add',
        cardId: card.id,
        trackingNumber: '123456789012',
        label: 'Lamp',
      },
    });
    const shipmentCard = parseToolText<{ card: Card; shipment: Shipment }>(added);
    expect(shipmentCard.shipment).toMatchObject({
      trackingNumber: '123456789012',
      carrier: 'fedex',
      label: 'Lamp',
      addedBy: 'Parcel Bot',
    });

    const fetched = parseToolText<{ card: Card }>(
      await client.callTool({
        name: 'get_card',
        arguments: { cardId: card.id },
      }),
    ).card;
    expect(fetched.shipments).toEqual([shipmentCard.shipment]);

    const search = parseToolText<{ cards: Card[] }>(
      await client.callTool({
        name: 'search_cards',
        arguments: { q: 'keplerparcel lamp' },
      }),
    );
    expect(search.cards.find((item) => item.id === card.id)?.shipments).toHaveLength(1);

    const compactCards: Array<Record<string, unknown>> = [];
    let compactCursor: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const compactPage = parseToolText<{
        cards: Array<Record<string, unknown>>;
        hasMore?: boolean;
        nextCursor?: string | null;
      }>(
        await client.callTool({
          name: 'list_cards',
          arguments: {
            view: 'compact',
            limit: 200,
            ...(compactCursor !== undefined ? { cursor: compactCursor } : {}),
          },
        }),
      );
      compactCards.push(...compactPage.cards);
      if (compactPage.hasMore !== true || compactPage.nextCursor == null) {
        break;
      }
      compactCursor = compactPage.nextCursor;
    }
    const compactRow = compactCards.find((item) => item.id === card.id);
    expect(compactRow).toBeDefined();
    expect(compactRow).not.toHaveProperty('shipments');

    const removed = parseToolText<{ card: Card }>(
      await client.callTool({
        name: 'manage_card_shipment',
        arguments: {
          action: 'remove',
          cardId: card.id,
          trackingNumber: '123456789012',
        },
      }),
    ).card;
    expect(removed.shipments).toEqual([]);

    const events = await db.collection('events').where('cardId', '==', card.id).get();
    expect(events.size).toBe(0);

    const activity = parseToolText<{ activity: Activity[] }>(
      await client.callTool({
        name: 'get_activity',
        arguments: { cardId: card.id },
      }),
    ).activity;
    expect(activity.map((entry) => entry.action)).toEqual(
      expect.arrayContaining(['card.shipment_added', 'card.shipment_removed']),
    );
    expect(activity.find((entry) => entry.action === 'card.shipment_added')?.agentName).toBe(
      'Parcel Bot',
    );
  });
});
