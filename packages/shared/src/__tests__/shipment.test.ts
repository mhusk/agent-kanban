import { describe, expect, it } from 'vitest';
import {
  AMAZON_TBA_TRACKING_MESSAGE,
  AddCardShipmentInputSchema,
  CardSchema,
  MAX_SHIPMENTS_PER_CARD,
  ShipmentSchema,
  TRACKING_NUMBER_CHARSET_MESSAGE,
} from '../index.js';
import { detectShipmentCarrier } from '../utils/shipmentCarrier.js';

const NOW = '2026-05-01T14:30:00.000Z';

const storedCard = {
  id: 'card_01',
  title: 'Replace HVAC air filter',
  description: '',
  status: 'todo' as const,
  tags: [],
  assignedUserIds: ['user_alex'],
  awareUserIds: [],
  visibleToUserIds: ['user_alex'],
  priorityScore: null,
  priorityReason: null,
  due: null,
  dueFirm: false,
  dueHasTime: false,
  recurrence: null,
  links: [],
  checklists: [],
  archived: false,
  enteredStatusAt: NOW,
  lastTouchedAt: NOW,
  createdBy: 'user_alex',
  createdAt: NOW,
  updatedAt: NOW,
  searchTokens: [],
  trelloUrl: null,
  trelloShortLink: null,
  dueSoonNotifiedAt: null,
  overdueNotifiedAt: null,
};

function storedShipment(trackingNumber: string) {
  return {
    trackingNumber,
    carrier: 'other' as const,
    label: null,
    followEta: false,
    onDelivered: 'note' as const,
    status: 'pending' as const,
    estimatedDelivery: null,
    lastEvent: null,
    lastCheckedAt: null,
    addedAt: NOW,
    addedBy: null,
  };
}

describe('detectShipmentCarrier', () => {
  it('detects UPS, FedEx, and USPS from well-known shapes', () => {
    expect(detectShipmentCarrier('1z999aa10123456784')).toBe('ups');
    expect(detectShipmentCarrier('  1Z999AA10123456784  ')).toBe('ups');
    expect(detectShipmentCarrier('123456789012')).toBe('fedex');
    expect(detectShipmentCarrier('123456789012345')).toBe('fedex');
    expect(detectShipmentCarrier('12345678901234567890')).toBe('fedex');
    expect(detectShipmentCarrier('92001118992233445566')).toBe('usps');
    expect(detectShipmentCarrier('940011189922334455667')).toBe('usps');
    expect(detectShipmentCarrier('9400111899223344556677')).toBe('usps');
  });

  it('returns null when the number does not match a known pattern', () => {
    expect(detectShipmentCarrier('1Z999AA1012345678')).toBeNull();
    expect(detectShipmentCarrier('1Z999AA101234567845')).toBeNull();
    expect(detectShipmentCarrier('12345678901')).toBeNull();
    expect(detectShipmentCarrier('1234567890123')).toBeNull();
    expect(detectShipmentCarrier('1234567890123456')).toBeNull();
    expect(detectShipmentCarrier('94001118992233445566771')).toBeNull();
    expect(detectShipmentCarrier('TBA123456789012')).toBeNull();
    expect(detectShipmentCarrier('not-a-tracking-number')).toBeNull();
    expect(detectShipmentCarrier('')).toBeNull();
  });
});

describe('shipment validation', () => {
  it('trims and uppercases a tracking number and detects an omitted carrier', () => {
    const parsed = AddCardShipmentInputSchema.parse({
      trackingNumber: '  1z999aa10123456784  ',
      label: ' Monitor ',
    });
    expect(parsed.trackingNumber).toBe('1Z999AA10123456784');
    expect(parsed.carrier).toBe('ups');
    expect(parsed.label).toBe('Monitor');
    expect(parsed.followEta).toBe(false);
    expect(parsed.onDelivered).toBe('note');
    expect(parsed.status).toBe('pending');
    expect(parsed.estimatedDelivery).toBeNull();
    expect(parsed.lastEvent).toBeNull();
  });

  it('keeps an explicit carrier, including null, instead of detecting one', () => {
    expect(
      AddCardShipmentInputSchema.parse({
        trackingNumber: '1Z999AA10123456784',
        carrier: 'other',
        followEta: true,
        onDelivered: 'complete',
        status: 'in_transit',
        estimatedDelivery: '2026-06-02',
        lastEvent: 'Departed facility',
      }),
    ).toMatchObject({
      carrier: 'other',
      followEta: true,
      onDelivered: 'complete',
      status: 'in_transit',
      estimatedDelivery: '2026-06-02',
      lastEvent: 'Departed facility',
    });

    expect(
      AddCardShipmentInputSchema.parse({
        trackingNumber: '1Z999AA10123456784',
        carrier: null,
      }).carrier,
    ).toBeNull();
  });

  it('rejects Amazon TBA numbers, empty values, and illegal characters', () => {
    const tba = AddCardShipmentInputSchema.safeParse({ trackingNumber: ' tba123456789 ' });
    expect(tba.success).toBe(false);
    if (!tba.success) {
      expect(tba.error.issues.some((issue) => issue.message === AMAZON_TBA_TRACKING_MESSAGE)).toBe(
        true,
      );
    }

    expect(AddCardShipmentInputSchema.safeParse({ trackingNumber: '   ' }).success).toBe(false);
    const spaced = AddCardShipmentInputSchema.safeParse({ trackingNumber: '1Z 999' });
    expect(spaced.success).toBe(false);
    if (!spaced.success) {
      expect(
        spaced.error.issues.some((issue) => issue.message === TRACKING_NUMBER_CHARSET_MESSAGE),
      ).toBe(true);
    }
    expect(
      AddCardShipmentInputSchema.safeParse({
        trackingNumber: '1Z999AA10123456784',
        estimatedDelivery: '06/02/2026',
      }).success,
    ).toBe(false);
    expect(
      AddCardShipmentInputSchema.safeParse({
        trackingNumber: '1Z999AA10123456784',
        addedAt: NOW,
      }).success,
    ).toBe(false);
  });

  it('reads a card that omits shipments as an empty list and rejects duplicates and an 11th package', () => {
    expect(CardSchema.parse(storedCard).shipments).toEqual([]);

    const shipment = ShipmentSchema.parse(storedShipment('PKG-1'));
    expect(shipment.trackingNumber).toBe('PKG-1');
    expect(shipment.trackerId).toBeNull();
    expect(shipment.trackingState).toBe('pending');
    expect(shipment.statusLabel).toBeNull();
    expect(shipment.statusMilestone).toBeNull();
    expect(shipment.lastSyncedAt).toBeNull();
    expect(shipment.handledKeys).toEqual([]);

    const duplicate = CardSchema.safeParse({
      ...storedCard,
      shipments: [storedShipment('pkg-1'), storedShipment('PKG-1')],
    });
    expect(duplicate.success).toBe(false);

    const tooMany = CardSchema.safeParse({
      ...storedCard,
      shipments: Array.from({ length: MAX_SHIPMENTS_PER_CARD + 1 }, (_, index) =>
        storedShipment(`PKG-${index + 1}`),
      ),
    });
    expect(tooMany.success).toBe(false);
  });
});
