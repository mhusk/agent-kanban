import { describe, expect, it } from 'vitest';
import {
  SHIP24_MONTHLY_TRACKER_CAP,
  ShipmentSchema,
  mapShip24Status,
  parseShip24WebhookPayload,
  planShipmentSync,
  ship24CourierCode,
  trackerCapDecision,
  type Ship24Snapshot,
  type Shipment,
} from '../index.js';

const NOW = '2026-06-01T15:00:00.000Z';
const LATER = '2026-06-02T15:00:00.000Z';

function shipment(overrides: Partial<Shipment> = {}): Shipment {
  return ShipmentSchema.parse({
    trackingNumber: '1Z999AA10123456784',
    carrier: 'ups',
    label: 'Monitor',
    followEta: false,
    onDelivered: 'note',
    status: 'pending',
    estimatedDelivery: null,
    lastEvent: null,
    lastCheckedAt: null,
    addedAt: NOW,
    addedBy: null,
    ...overrides,
  });
}

function snapshot(overrides: Partial<Ship24Snapshot> = {}): Ship24Snapshot {
  return {
    trackerId: 'tracker-1',
    trackingNumber: '1Z999AA10123456784',
    milestone: 'in_transit',
    estimatedDeliveryPresent: false,
    estimatedDelivery: null,
    event: {
      eventId: 'event-1',
      description: 'Departed facility',
      location: 'Louisville, KY',
      time: '2026-06-01T12:00:00',
      milestone: 'in_transit',
    },
    ...overrides,
  };
}

describe('mapShip24Status', () => {
  it('maps every Ship24 milestone onto status and a label', () => {
    expect(mapShip24Status('pending')).toEqual({
      status: 'pending',
      statusLabel: 'Pending',
      milestone: 'pending',
    });
    expect(mapShip24Status('info_received')).toMatchObject({
      status: 'pending',
      statusLabel: 'Info received',
    });
    expect(mapShip24Status('in_transit')?.status).toBe('in_transit');
    expect(mapShip24Status('out_for_delivery')?.status).toBe('out_for_delivery');
    expect(mapShip24Status('available_for_pickup')).toMatchObject({
      status: 'out_for_delivery',
      statusLabel: 'Available for pickup',
    });
    expect(mapShip24Status('delivered')?.status).toBe('delivered');
    expect(mapShip24Status('failed_attempt')).toMatchObject({
      status: 'exception',
      statusLabel: 'Failed attempt',
      milestone: 'failed_attempt',
    });
    expect(mapShip24Status('exception')).toMatchObject({
      status: 'exception',
      statusLabel: 'Exception',
    });
    expect(mapShip24Status('lost')).toBeNull();
  });
});

describe('tracker cap', () => {
  it('reserves a slot below the monthly cap and stops at the cap', () => {
    expect(SHIP24_MONTHLY_TRACKER_CAP).toBe(10);
    for (let count = 0; count < SHIP24_MONTHLY_TRACKER_CAP; count += 1) {
      expect(trackerCapDecision(count)).toBe('reserve');
    }
    expect(trackerCapDecision(10)).toBe('untracked');
    expect(trackerCapDecision(11)).toBe('untracked');
    expect(trackerCapDecision(-1)).toBe('untracked');
    expect(trackerCapDecision(1.5)).toBe('untracked');
  });
});

describe('ship24CourierCode', () => {
  it('sends a courier hint only for a detected carrier', () => {
    expect(ship24CourierCode('usps')).toBe('us-post');
    expect(ship24CourierCode('ups')).toBe('ups');
    expect(ship24CourierCode('fedex')).toBe('fedex');
    expect(ship24CourierCode('other')).toBeNull();
    expect(ship24CourierCode(null)).toBeNull();
  });
});

describe('planShipmentSync', () => {
  it('sets a due date when followEta is on and the ETA changes', () => {
    const first = planShipmentSync(
      shipment({ followEta: true }),
      snapshot({
        estimatedDeliveryPresent: true,
        estimatedDelivery: '2026-06-04',
      }),
      LATER,
    );
    expect(first.dueDate).toBe('2026-06-04');
    expect(first.shipment.estimatedDelivery).toBe('2026-06-04');
    expect(first.shipment.lastEvent).toEqual({
      description: 'Departed facility',
      location: 'Louisville, KY',
      time: '2026-06-01T12:00:00',
    });
    expect(first.shipment.lastSyncedAt).toBe(LATER);

    const second = planShipmentSync(
      first.shipment,
      snapshot({
        estimatedDeliveryPresent: true,
        estimatedDelivery: '2026-06-04',
      }),
      '2026-06-03T15:00:00.000Z',
    );
    expect(second.changed).toBe(false);
    expect(second.dueDate).toBeNull();
  });

  it('leaves the due date alone when followEta is off', () => {
    const plan = planShipmentSync(
      shipment({ followEta: false, estimatedDelivery: '2026-06-01' }),
      snapshot({
        estimatedDeliveryPresent: true,
        estimatedDelivery: '2026-06-04',
      }),
      LATER,
    );
    expect(plan.dueDate).toBeNull();
    expect(plan.comments).toEqual([
      'ETA for Monitor (1Z999AA10123456784) moved from 2026-06-01 to 2026-06-04.',
    ]);
  });

  it('comments once when the ETA moves later', () => {
    const current = shipment({ estimatedDelivery: '2026-06-01', followEta: true });
    const moved = snapshot({
      estimatedDeliveryPresent: true,
      estimatedDelivery: '2026-06-08',
      event: {
        eventId: 'event-delay',
        description: 'Arrival delayed',
        location: null,
        time: '2026-06-02T12:00:00',
        milestone: 'in_transit',
      },
    });
    const first = planShipmentSync(current, moved, LATER);
    expect(first.comments).toEqual([
      'ETA for Monitor (1Z999AA10123456784) moved from 2026-06-01 to 2026-06-08.',
    ]);
    expect(first.dueDate).toBe('2026-06-08');

    const second = planShipmentSync(first.shipment, moved, '2026-06-03T15:00:00.000Z');
    expect(second.changed).toBe(false);
    expect(second.comments).toEqual([]);
    expect(second.dueDate).toBeNull();
  });

  it('comments once per exception or failed-attempt event', () => {
    const exception = snapshot({
      milestone: 'exception',
      event: {
        eventId: 'event-ex',
        description: 'Held at customs',
        location: 'Memphis, TN',
        time: '2026-06-02T12:00:00',
        milestone: 'exception',
      },
    });
    const first = planShipmentSync(shipment(), exception, LATER);
    expect(first.shipment.status).toBe('exception');
    expect(first.shipment.statusLabel).toBe('Exception');
    expect(first.shipment.statusMilestone).toBe('exception');
    expect(first.comments).toEqual([
      'Shipment exception for Monitor (1Z999AA10123456784): Held at customs.',
    ]);

    const replay = planShipmentSync(first.shipment, exception, '2026-06-03T15:00:00.000Z');
    expect(replay.comments).toEqual([]);
    expect(replay.changed).toBe(false);

    const attempt = snapshot({
      milestone: 'failed_attempt',
      event: {
        eventId: 'event-fail',
        description: 'No one home',
        location: null,
        time: '2026-06-03T12:00:00',
        milestone: 'failed_attempt',
      },
    });
    const failed = planShipmentSync(first.shipment, attempt, '2026-06-03T16:00:00.000Z');
    expect(failed.shipment.statusLabel).toBe('Failed attempt');
    expect(failed.comments).toEqual([
      'Delivery attempt failed for Monitor (1Z999AA10123456784): No one home.',
    ]);
    const failedReplay = planShipmentSync(failed.shipment, attempt, '2026-06-03T17:00:00.000Z');
    expect(failedReplay.comments).toEqual([]);
  });

  it('completes once when onDelivered is complete, and notes once otherwise', () => {
    const delivered = snapshot({
      milestone: 'delivered',
      estimatedDeliveryPresent: true,
      estimatedDelivery: '2026-06-04',
      event: {
        eventId: 'event-delivered',
        description: 'Delivered',
        location: 'Front desk',
        time: '2026-06-04T18:00:00',
        milestone: 'delivered',
      },
    });

    const completing = planShipmentSync(
      shipment({ onDelivered: 'complete', followEta: true, estimatedDelivery: '2026-06-01' }),
      delivered,
      LATER,
    );
    expect(completing.complete).toBe(true);
    expect(completing.comments).toEqual([
      'ETA for Monitor (1Z999AA10123456784) moved from 2026-06-01 to 2026-06-04.',
    ]);
    expect(completing.dueDate).toBeNull();
    expect(completing.shipment.status).toBe('delivered');

    const completingAgain = planShipmentSync(
      completing.shipment,
      delivered,
      '2026-06-05T15:00:00.000Z',
    );
    expect(completingAgain.complete).toBe(false);
    expect(completingAgain.changed).toBe(false);

    const noting = planShipmentSync(
      shipment({ onDelivered: 'note', followEta: true }),
      delivered,
      LATER,
    );
    expect(noting.complete).toBe(false);
    expect(noting.dueDate).toBe('2026-06-04');
    expect(noting.comments).toEqual(['Monitor (1Z999AA10123456784) was delivered.']);

    const notingAgain = planShipmentSync(noting.shipment, delivered, '2026-06-05T15:00:00.000Z');
    expect(notingAgain.comments).toEqual([]);
    expect(notingAgain.complete).toBe(false);
    expect(notingAgain.changed).toBe(false);
  });
});

describe('parseShip24WebhookPayload', () => {
  it('ignores empty, test, and incomplete payloads', () => {
    expect(parseShip24WebhookPayload(undefined)).toEqual([]);
    expect(parseShip24WebhookPayload(null)).toEqual([]);
    expect(parseShip24WebhookPayload({})).toEqual([]);
    expect(parseShip24WebhookPayload({ trackings: [] })).toEqual([]);
    expect(parseShip24WebhookPayload({ message: 'test' })).toEqual([]);
    expect(parseShip24WebhookPayload({ trackings: [{ shipment: {} }] })).toEqual([]);
  });

  it('reads tracker identity, milestone, ETA, and the latest event', () => {
    const [parsed] = parseShip24WebhookPayload({
      trackings: [
        {
          tracker: { trackerId: 'tracker-1', trackingNumber: '1z999aa10123456784' },
          shipment: {
            statusMilestone: 'out_for_delivery',
            delivery: { estimatedDeliveryDate: '2026-06-04T18:00:00' },
          },
          events: [
            { eventId: 'older', status: 'Picked up', order: 1, statusMilestone: 'in_transit' },
            {
              eventId: 'newer',
              status: 'Out for delivery',
              occurrenceDatetime: '2026-06-04T08:00:00',
              location: 'Austin, TX',
              order: 2,
              statusMilestone: 'out_for_delivery',
            },
          ],
        },
      ],
    });
    expect(parsed).toMatchObject({
      trackerId: 'tracker-1',
      trackingNumber: '1Z999AA10123456784',
      milestone: 'out_for_delivery',
      estimatedDeliveryPresent: true,
      estimatedDelivery: '2026-06-04',
      event: {
        eventId: 'newer',
        description: 'Out for delivery',
        location: 'Austin, TX',
        time: '2026-06-04T08:00:00',
      },
    });
  });
});
