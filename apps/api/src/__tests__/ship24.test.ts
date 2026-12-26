import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';
import {
  CardSchema,
  ShipmentSchema,
  planShipmentSync,
  type Card,
  type Ship24Snapshot,
  type Shipment,
} from '@agent-kanban/shared';
import { bearerSecretMatches, handleShip24Webhook } from '../handlers/ship24Webhook.js';
import { addCardShipmentHandler, removeCardShipmentHandler } from '../handlers/shipments.js';
import { createShip24Client, Ship24RequestError } from '../services/ship24Client.js';
import {
  applyShip24Snapshot,
  applyShipmentSyncToCard,
  deleteShipmentIndex,
  runShip24Poll,
  shipmentTrackingSkip,
  trackerIndexId,
  trackingNumberIndexId,
} from '../services/ship24Sync.js';
import type { AuthContext } from '../types/express.js';

const NOW = '2026-06-01T15:00:00.000Z';
const SECRET = 'ship24-webhook-test-secret';
const API_KEY = 'ship24-api-test-key';

function shipment(overrides: Partial<Shipment> = {}): Shipment {
  return ShipmentSchema.parse({
    trackingNumber: '1Z999AA10123456784',
    carrier: 'ups',
    label: 'Monitor',
    followEta: true,
    onDelivered: 'note',
    status: 'pending',
    estimatedDelivery: '2026-06-01',
    lastEvent: null,
    lastCheckedAt: null,
    addedAt: NOW,
    addedBy: null,
    ...overrides,
  });
}

function cardWith(item: Shipment, overrides: Record<string, unknown> = {}): Card {
  return CardSchema.parse({
    id: 'card_01',
    title: 'Monitor delivery',
    description: '',
    status: 'todo',
    tags: [],
    assignedUserIds: ['user_alex'],
    awareUserIds: [],
    visibleToUserIds: ['user_alex'],
    priorityScore: 40,
    priorityReason: 'Waiting on delivery',
    priorityEscalatedNotifiedAt: '2026-05-20T15:00:00.000Z',
    due: '2026-06-01T15:00:00.000Z',
    dueFirm: true,
    dueHasTime: true,
    recurrence: null,
    shipments: [item],
    archived: false,
    enteredStatusAt: NOW,
    lastTouchedAt: NOW,
    createdBy: 'user_alex',
    createdAt: NOW,
    updatedAt: NOW,
    searchTokens: [],
    trelloUrl: null,
    trelloShortLink: null,
    dueSoonNotifiedAt: '2026-05-30T15:00:00.000Z',
    overdueNotifiedAt: null,
    ...overrides,
  });
}

function snapshot(overrides: Partial<Ship24Snapshot> = {}): Ship24Snapshot {
  return {
    trackerId: 'tracker-1',
    trackingNumber: '1Z999AA10123456784',
    milestone: 'in_transit',
    estimatedDeliveryPresent: true,
    estimatedDelivery: '2026-06-04',
    event: {
      eventId: 'event-1',
      description: 'Departed facility',
      location: 'Louisville, KY',
      time: '2026-06-02T12:00:00',
      milestone: 'in_transit',
    },
    ...overrides,
  };
}

describe('Ship24 webhook auth', () => {
  it('accepts the bearer secret and rejects a bad or missing header', async () => {
    expect(bearerSecretMatches(`Bearer ${SECRET}`, SECRET)).toBe(true);
    expect(bearerSecretMatches('Bearer wrong-secret', SECRET)).toBe(false);
    expect(bearerSecretMatches(undefined, SECRET)).toBe(false);
    expect(bearerSecretMatches(`Bearer ${SECRET}`, '')).toBe(false);

    const applied: Ship24Snapshot[] = [];
    const missing = await invokeWebhook(undefined, {}, applied);
    expect(missing.statusCode).toBe(401);
    expect(applied).toHaveLength(0);

    const bad = await invokeWebhook('Bearer wrong-secret', {}, applied);
    expect(bad.statusCode).toBe(401);

    const empty = await invokeWebhook(`Bearer ${SECRET}`, {}, applied);
    expect(empty.statusCode).toBe(200);
    expect(empty.body).toEqual({ received: true });
    expect(applied).toHaveLength(0);

    const tracking = snapshot();
    const accepted = await invokeWebhook(
      `Bearer ${SECRET}`,
      {
        trackings: [
          {
            tracker: { trackerId: tracking.trackerId, trackingNumber: tracking.trackingNumber },
            shipment: {
              statusMilestone: 'in_transit',
              delivery: { estimatedDeliveryDate: '2026-06-04T18:00:00' },
            },
            events: [
              {
                eventId: 'event-1',
                status: 'Departed facility',
                location: 'Louisville, KY',
                occurrenceDatetime: '2026-06-02T12:00:00',
                statusMilestone: 'in_transit',
              },
            ],
          },
        ],
      },
      applied,
    );
    expect(accepted.statusCode).toBe(200);
    expect(applied).toHaveLength(1);
    expect(applied[0]?.trackingNumber).toBe('1Z999AA10123456784');

    const failed = await handleAndCapture(`Bearer ${SECRET}`, { trackings: [] }, async () => {
      throw new Error('firestore unavailable');
    });
    expect(failed.statusCode).toBe(200);

    const broken = await handleAndCapture(
      `Bearer ${SECRET}`,
      {
        trackings: [
          {
            tracker: { trackerId: 'tracker-1', trackingNumber: '1Z999AA10123456784' },
            shipment: { statusMilestone: 'in_transit' },
            events: [],
          },
        ],
      },
      async () => {
        throw new Error('firestore unavailable');
      },
    );
    expect(broken.statusCode).toBe(500);
  });
});

describe('Ship24 client', () => {
  it('creates a tracker and reads results without putting the key in errors', async () => {
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api.ship24.com/public/v1/trackers');
      expect(init?.headers).toMatchObject({ Authorization: `Bearer ${API_KEY}` });
      expect(JSON.parse(String(init?.body))).toEqual({
        trackingNumber: '1Z999AA10123456784',
        courierCode: ['ups'],
      });
      return new Response(JSON.stringify({ data: { tracker: { trackerId: 'tracker-1' } } }), {
        status: 201,
      });
    });
    const client = createShip24Client(API_KEY, fetchImpl as typeof fetch);
    await expect(
      client.createTracker({ trackingNumber: '1Z999AA10123456784', courierCode: 'ups' }),
    ).resolves.toEqual({ trackerId: 'tracker-1' });

    fetchImpl.mockImplementation(async () => {
      return new Response(
        JSON.stringify({ errors: [{ code: 'validation_error', message: API_KEY }] }),
        { status: 422 },
      );
    });
    await expect(
      client.createTracker({ trackingNumber: '123456789012', courierCode: null }),
    ).rejects.toMatchObject({
      name: 'Ship24RequestError',
      status: 422,
      ship24Code: 'validation_error',
    });
    try {
      await client.createTracker({ trackingNumber: '123456789012', courierCode: null });
    } catch (error) {
      expect(error).toBeInstanceOf(Ship24RequestError);
      expect(error instanceof Error ? error.message : '').toBe(
        'Ship24 request failed (422, validation_error)',
      );
      expect(error instanceof Error ? error.message : '').not.toContain(API_KEY);
    }
  });
});

describe('shipment tracking cap', () => {
  it('does not ask Ship24 to create a tracker once the monthly count is at the cap', () => {
    expect(
      shipmentTrackingSkip({
        apiKeyPresent: true,
        trackingNumber: '1Z999AA10123456784',
        monthCount: 9,
      }),
    ).toBeNull();
    expect(
      shipmentTrackingSkip({
        apiKeyPresent: true,
        trackingNumber: '1Z999AA10123456784',
        monthCount: 10,
      }),
    ).toBe('Monthly Ship24 tracker limit reached');
    expect(
      shipmentTrackingSkip({
        apiKeyPresent: false,
        trackingNumber: '1Z999AA10123456784',
        monthCount: 0,
      }),
    ).toBe('Ship24 is not configured');
  });
});

describe('followEta due date', () => {
  it('stores the new ETA as a date-only due and leaves the priority floor alone', () => {
    const current = shipment();
    const plan = planShipmentSync(current, snapshot(), '2026-06-02T15:00:00.000Z');
    expect(plan.dueDate).toBe('2026-06-04');
    const patched = applyShipmentSyncToCard(
      cardWith(current),
      current.trackingNumber,
      plan,
      new Date('2026-06-02T15:00:00.000Z'),
      'UTC',
    );
    expect(patched).not.toBeNull();
    expect(patched?.dueChanged).toBe(true);
    expect(patched?.card.due).toBe('2026-06-04');
    expect(patched?.card.dueHasTime).toBe(false);
    expect(patched?.card.dueFirm).toBe(true);
    expect(patched?.card.dueSoonNotifiedAt).toBeNull();
    expect(patched?.card.overdueNotifiedAt).toBeNull();
    expect(patched?.card.priorityScore).toBe(40);
    expect(patched?.card.priorityReason).toBe('Waiting on delivery');
    expect(patched?.card.priorityEscalatedNotifiedAt).toBeNull();
  });
});

describe('per-card shipmentIndex scoping and Ship24 fan-out', () => {
  const authA: AuthContext = {
    userId: 'user-alex',
    ownerUserId: 'user-alex',
    role: 'member',
    actorType: 'human',
    displayName: 'Alex Rivera',
    handle: 'alex',
    email: 'alex@example.test',
    workosUserId: null,
  };

  const authB: AuthContext = {
    userId: 'user-sam',
    ownerUserId: 'user-sam',
    role: 'member',
    actorType: 'human',
    displayName: 'Sam Rivera',
    handle: 'sam',
    email: 'sam@example.test',
    workosUserId: null,
  };

  it('isolates shipmentIndex per card, fans out snapshots to all matching cards, and protects card A when user B removes the tracking number', async () => {
    const trackingNumber = 'MARKERTRACK12345678';
    const fake = createInMemoryDb({
      [`cards/card-user-a`]: cardWith(shipment(), {
        id: 'card-user-a',
        title: 'User A private order',
        assignedUserIds: ['user-alex'],
        visibleToUserIds: ['user-alex'],
        createdBy: 'user-alex',
        shipments: [],
      }),
      [`cards/card-user-b`]: cardWith(shipment(), {
        id: 'card-user-b',
        title: 'User B private order',
        assignedUserIds: ['user-sam'],
        visibleToUserIds: ['user-sam'],
        createdBy: 'user-sam',
        shipments: [],
      }),
    });

    await addCardShipmentHandler(authA, 'card-user-a', { trackingNumber }, { db: fake.db });
    await addCardShipmentHandler(authB, 'card-user-b', { trackingNumber }, { db: fake.db });

    // Both cards have their own scoped index documents rather than overwriting a shared global doc.
    expect(
      fake.store.has(`shipmentIndex/${trackingNumberIndexId(trackingNumber, 'card-user-a')}`),
    ).toBe(true);
    expect(
      fake.store.has(`shipmentIndex/${trackingNumberIndexId(trackingNumber, 'card-user-b')}`),
    ).toBe(true);

    const first = await applyShip24Snapshot(
      fake.db,
      snapshot({
        trackerId: null,
        trackingNumber,
        milestone: 'in_transit',
        estimatedDeliveryPresent: false,
        estimatedDelivery: null,
        event: {
          eventId: 'evt-transit',
          description: 'Arrived at regional hub',
          location: 'Memphis, TN',
          time: '2026-06-02T12:00:00',
          milestone: 'in_transit',
        },
      }),
      { now: new Date('2026-06-02T15:00:00.000Z'), timeZone: 'UTC' },
    );
    expect(first).toBe('applied');

    const cardAAfterFirst = CardSchema.parse(fake.store.get('cards/card-user-a'));
    const cardBAfterFirst = CardSchema.parse(fake.store.get('cards/card-user-b'));
    expect(cardAAfterFirst.shipments[0]?.status).toBe('in_transit');
    expect(cardBAfterFirst.shipments[0]?.status).toBe('in_transit');

    // User B removes the tracking number from card B; card A's index entry must remain intact.
    await removeCardShipmentHandler(authB, 'card-user-b', trackingNumber, {}, { db: fake.db });
    expect(
      fake.store.has(`shipmentIndex/${trackingNumberIndexId(trackingNumber, 'card-user-b')}`),
    ).toBe(false);
    expect(
      fake.store.has(`shipmentIndex/${trackingNumberIndexId(trackingNumber, 'card-user-a')}`),
    ).toBe(true);

    const second = await applyShip24Snapshot(
      fake.db,
      snapshot({
        trackerId: null,
        trackingNumber,
        milestone: 'out_for_delivery',
        estimatedDeliveryPresent: false,
        estimatedDelivery: null,
        event: {
          eventId: 'evt-ofd',
          description: 'Out for delivery',
          location: 'Austin, TX',
          time: '2026-06-03T08:00:00',
          milestone: 'out_for_delivery',
        },
      }),
      { now: new Date('2026-06-03T10:00:00.000Z'), timeZone: 'UTC' },
    );
    expect(second).toBe('applied');

    const cardAAfterSecond = CardSchema.parse(fake.store.get('cards/card-user-a'));
    expect(cardAAfterSecond.shipments[0]?.status).toBe('out_for_delivery');
  });

  it('preserves legacy unscoped index docs owned by another card and migrates/deletes only when cardId matches', async () => {
    const trackingNumber = '1Z999AA10123456784';
    const itemA = shipment({
      trackingNumber,
      trackerId: 'tracker-legacy-1',
      trackingState: 'tracked',
      status: 'pending',
    });
    const fake = createInMemoryDb({
      'cards/card-user-a': cardWith(itemA, {
        id: 'card-user-a',
        assignedUserIds: ['user-alex'],
        visibleToUserIds: ['user-alex'],
        createdBy: 'user-alex',
      }),
      [`shipmentIndex/tn_${trackingNumber}`]: {
        cardId: 'card-user-a',
        trackingNumber,
        trackerId: 'tracker-legacy-1',
        active: true,
        lastSyncedAt: null,
      },
      'shipmentIndex/id_tracker-legacy-1': {
        cardId: 'card-user-a',
        trackingNumber,
        trackerId: 'tracker-legacy-1',
        active: true,
        lastSyncedAt: null,
      },
    });

    // User B deleting a shipment with the same tracking number/trackerId must NOT delete card A's legacy docs.
    await deleteShipmentIndex(fake.db, 'card-user-b', itemA);
    expect(fake.store.has(`shipmentIndex/tn_${trackingNumber}`)).toBe(true);
    expect(fake.store.has('shipmentIndex/id_tracker-legacy-1')).toBe(true);

    // Incoming snapshot still locates card A via legacy docs and migrates it to scoped docs.
    const result = await applyShip24Snapshot(
      fake.db,
      snapshot({
        trackerId: 'tracker-legacy-1',
        trackingNumber,
        milestone: 'in_transit',
      }),
      { now: new Date('2026-06-02T15:00:00.000Z'), timeZone: 'UTC' },
    );
    expect(result).toBe('applied');
    expect(CardSchema.parse(fake.store.get('cards/card-user-a')).shipments[0]?.status).toBe(
      'in_transit',
    );
    expect(
      fake.store.has(`shipmentIndex/${trackingNumberIndexId(trackingNumber, 'card-user-a')}`),
    ).toBe(true);
    expect(
      fake.store.has(`shipmentIndex/${trackerIndexId('tracker-legacy-1', 'card-user-a')}`),
    ).toBe(true);
    expect(fake.store.has(`shipmentIndex/tn_${trackingNumber}`)).toBe(false);
    expect(fake.store.has('shipmentIndex/id_tracker-legacy-1')).toBe(false);

    // If a legacy doc still exists and card A deletes its own shipment, deleteShipmentIndex removes both scoped and owned legacy docs.
    fake.store.set(`shipmentIndex/tn_${trackingNumber}`, {
      cardId: 'card-user-a',
      trackingNumber,
      trackerId: 'tracker-legacy-1',
      active: true,
      lastSyncedAt: null,
    });
    await deleteShipmentIndex(fake.db, 'card-user-a', itemA);
    expect(fake.store.has(`shipmentIndex/tn_${trackingNumber}`)).toBe(false);
    expect(
      fake.store.has(`shipmentIndex/${trackingNumberIndexId(trackingNumber, 'card-user-a')}`),
    ).toBe(false);
    expect(
      fake.store.has(`shipmentIndex/${trackerIndexId('tracker-legacy-1', 'card-user-a')}`),
    ).toBe(false);
  });

  it('deduplicates shared trackerId values during runShip24Poll and updates all matching cards', async () => {
    const trackingNumber = '1Z999AA10123456784';
    const sharedTrackerId = 'tracker-shared-1';
    const item = shipment({
      trackingNumber,
      trackerId: sharedTrackerId,
      trackingState: 'tracked',
      status: 'pending',
      lastSyncedAt: '2026-05-30T00:00:00.000Z',
    });
    const fake = createInMemoryDb({
      'cards/card-user-a': cardWith(item, {
        id: 'card-user-a',
        assignedUserIds: ['user-alex'],
        visibleToUserIds: ['user-alex'],
        createdBy: 'user-alex',
      }),
      'cards/card-user-b': cardWith(item, {
        id: 'card-user-b',
        assignedUserIds: ['user-sam'],
        visibleToUserIds: ['user-sam'],
        createdBy: 'user-sam',
      }),
      [`shipmentIndex/${trackingNumberIndexId(trackingNumber, 'card-user-a')}`]: {
        cardId: 'card-user-a',
        trackingNumber,
        trackerId: sharedTrackerId,
        active: true,
        lastSyncedAt: '2026-05-30T00:00:00.000Z',
      },
      [`shipmentIndex/${trackerIndexId(sharedTrackerId, 'card-user-a')}`]: {
        cardId: 'card-user-a',
        trackingNumber,
        trackerId: sharedTrackerId,
        active: true,
        lastSyncedAt: '2026-05-30T00:00:00.000Z',
      },
      [`shipmentIndex/${trackingNumberIndexId(trackingNumber, 'card-user-b')}`]: {
        cardId: 'card-user-b',
        trackingNumber,
        trackerId: sharedTrackerId,
        active: true,
        lastSyncedAt: '2026-05-30T00:00:00.000Z',
      },
      [`shipmentIndex/${trackerIndexId(sharedTrackerId, 'card-user-b')}`]: {
        cardId: 'card-user-b',
        trackingNumber,
        trackerId: sharedTrackerId,
        active: true,
        lastSyncedAt: '2026-05-30T00:00:00.000Z',
      },
    });

    const getTrackerResults = vi.fn(async (id: string) =>
      snapshot({
        trackerId: id,
        trackingNumber,
        milestone: 'in_transit',
      }),
    );

    const summary = await runShip24Poll(new Date('2026-06-02T15:00:00.000Z'), {
      db: fake.db,
      readApiKey: () => API_KEY,
      client: {
        createTracker: vi.fn(),
        getTrackerResults,
      },
      timeZone: 'UTC',
    });

    expect(summary).toEqual({ checked: 1, refreshed: 1 });
    expect(getTrackerResults).toHaveBeenCalledTimes(1);
    expect(getTrackerResults).toHaveBeenCalledWith(sharedTrackerId);
    expect(CardSchema.parse(fake.store.get('cards/card-user-a')).shipments[0]?.status).toBe(
      'in_transit',
    );
    expect(CardSchema.parse(fake.store.get('cards/card-user-b')).shipments[0]?.status).toBe(
      'in_transit',
    );
  });
});

function createInMemoryDb(seed: Record<string, Record<string, unknown>>): {
  db: Firestore;
  store: Map<string, Record<string, unknown>>;
} {
  const store = new Map<string, Record<string, unknown>>();
  for (const [docPath, value] of Object.entries(seed)) {
    store.set(docPath, structuredClone(value));
  }

  const readDoc = (docPath: string, id: string) => {
    const data = store.get(docPath);
    return {
      id,
      exists: data !== undefined,
      data: () => (data === undefined ? undefined : structuredClone(data)),
    };
  };

  const writeDoc = (
    docPath: string,
    data: Record<string, unknown>,
    options?: { merge?: boolean },
  ) => {
    if (options?.merge && store.has(docPath)) {
      store.set(docPath, { ...store.get(docPath)!, ...structuredClone(data) });
    } else {
      store.set(docPath, structuredClone(data));
    }
  };

  const makeDocRef = (collectionPath: string, id: string) => {
    const docPath = `${collectionPath}/${id}`;
    return {
      id,
      path: docPath,
      collection(subName: string) {
        return makeCollection(`${docPath}/${subName}`);
      },
      async get() {
        return readDoc(docPath, id);
      },
      async set(data: Record<string, unknown>, options?: { merge?: boolean }) {
        writeDoc(docPath, data, options);
      },
      async delete() {
        store.delete(docPath);
      },
    };
  };

  const makeQuery = (
    collectionPath: string,
    filters: Array<{ field: string; op: string; value: unknown }>,
    limitN?: number,
  ) => ({
    where(field: string, op: string, value: unknown) {
      return makeQuery(collectionPath, [...filters, { field, op, value }], limitN);
    },
    limit(count: number) {
      return makeQuery(collectionPath, filters, count);
    },
    async get() {
      const prefix = `${collectionPath}/`;
      let rows = [...store.entries()]
        .filter(([key]) => key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
        .map(([key, value]) => ({
          id: key.slice(prefix.length),
          data: structuredClone(value),
        }))
        .filter((row) =>
          filters.every((filter) => {
            if (filter.op === '==') {
              return row.data[filter.field] === filter.value;
            }
            throw new Error(`Unsupported query op: ${filter.op}`);
          }),
        );
      if (limitN !== undefined) {
        rows = rows.slice(0, limitN);
      }
      return {
        size: rows.length,
        docs: rows.map((row) => ({
          id: row.id,
          data: () => structuredClone(row.data),
        })),
      };
    },
  });

  const makeCollection = (collectionPath: string) => ({
    doc(id: string) {
      return makeDocRef(collectionPath, id);
    },
    where(field: string, op: string, value: unknown) {
      return makeQuery(collectionPath, [{ field, op, value }]);
    },
  });

  const db = {
    collection(name: string) {
      return makeCollection(name);
    },
    batch() {
      const ops: Array<() => void> = [];
      return {
        delete(ref: { path: string }) {
          ops.push(() => {
            store.delete(ref.path);
          });
        },
        async commit() {
          for (const op of ops) {
            op();
          }
        },
      };
    },
    async runTransaction<T>(
      fn: (tx: {
        get: (ref: { path: string; id: string }) => Promise<ReturnType<typeof readDoc>>;
        set: (
          ref: { path: string },
          data: Record<string, unknown>,
          options?: { merge?: boolean },
        ) => void;
        delete: (ref: { path: string }) => void;
      }) => Promise<T>,
    ): Promise<T> {
      const writes: Array<() => void> = [];
      const tx = {
        async get(ref: { path: string; id: string }) {
          return readDoc(ref.path, ref.id);
        },
        set(ref: { path: string }, data: Record<string, unknown>, options?: { merge?: boolean }) {
          writes.push(() => writeDoc(ref.path, data, options));
        },
        delete(ref: { path: string }) {
          writes.push(() => {
            store.delete(ref.path);
          });
        },
      };
      const result = await fn(tx);
      for (const write of writes) {
        write();
      }
      return result;
    },
  };

  return { db: db as unknown as Firestore, store };
}

async function invokeWebhook(
  authorization: string | undefined,
  body: unknown,
  applied: Ship24Snapshot[],
): Promise<{ statusCode: number; body: unknown }> {
  return handleAndCapture(authorization, body, async (snapshot) => {
    applied.push(snapshot);
  });
}

async function handleAndCapture(
  authorization: string | undefined,
  body: unknown,
  apply: (snapshot: Ship24Snapshot) => Promise<void>,
): Promise<{ statusCode: number; body: unknown }> {
  const state = { statusCode: 200, body: undefined as unknown };
  const res = {
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      state.body = payload;
    },
  };
  await handleShip24Webhook(
    {
      header: (name) => (name.toLowerCase() === 'authorization' ? authorization : undefined),
      body,
    },
    res,
    {
      readSecret: () => SECRET,
      apply,
    },
  );
  return state;
}
