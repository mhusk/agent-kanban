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
import { createShip24Client, Ship24RequestError } from '../services/ship24Client.js';
import { applyShipmentSyncToCard, shipmentTrackingSkip } from '../services/ship24Sync.js';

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
