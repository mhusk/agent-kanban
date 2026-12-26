import {
  AddCardShipmentInputSchema,
  CardMutationMetaInputSchema,
  EntityIdSchema,
  MAX_SHIPMENTS_PER_CARD,
  ShipmentSchema,
  TrackingNumberSchema,
  type Card,
  type PublicCard,
  type Shipment,
} from '@agent-kanban/shared';
import { logCaughtError } from '../lib/errorLog.js';
import { AppError, parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import {
  attachShip24Tracker,
  deleteShipmentIndex,
  reloadPublicShipment,
} from '../services/ship24Sync.js';
import type { AuthContext } from '../types/express.js';
import { mutateCardInTransaction } from './checklists.js';
import type { HandlerDeps } from './cards.js';

function addedByFromAuth(auth: AuthContext): string | null {
  if (auth.actorType !== 'agent') {
    return null;
  }
  const name = auth.agentName?.trim() ?? '';
  if (name.length === 0) {
    return null;
  }
  return name.slice(0, 120);
}

export async function addCardShipmentHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard; shipment: Shipment }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(AddCardShipmentInputSchema, rawInput, 'Invalid shipment payload');
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  const { card, extra: shipment } = await mutateCardInTransaction(
    db,
    auth,
    cardId,
    input.ifUpdatedAt,
    input.note,
    getNow,
    (existing, nowIso) => {
      if (existing.shipments.some((item) => item.trackingNumber === input.trackingNumber)) {
        throw new AppError(
          409,
          'DUPLICATE_SHIPMENT',
          `Tracking number "${input.trackingNumber}" is already on this card`,
        );
      }
      if (existing.shipments.length >= MAX_SHIPMENTS_PER_CARD) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          `A card can track at most ${MAX_SHIPMENTS_PER_CARD} shipments`,
        );
      }

      const nextShipment = ShipmentSchema.parse({
        trackingNumber: input.trackingNumber,
        carrier: input.carrier,
        label: input.label,
        followEta: input.followEta,
        onDelivered: input.onDelivered,
        status: input.status,
        estimatedDelivery: input.estimatedDelivery,
        lastEvent: input.lastEvent,
        lastCheckedAt: null,
        addedAt: nowIso,
        addedBy: addedByFromAuth(auth),
      });
      const nextCard: Card = {
        ...existing,
        shipments: [...existing.shipments, nextShipment],
        lastTouchedAt: nowIso,
        updatedAt: nowIso,
      };

      return {
        nextCard,
        action: 'card.shipment_added',
        diff: {
          shipment: {
            from: null,
            to: nextShipment,
          },
        },
        extra: nextShipment,
      };
    },
  );

  let tracked = shipment;
  let publicCard = card;
  try {
    tracked = await attachShip24Tracker(db, cardId, shipment, { now: getNow() });
    const reloaded = await reloadPublicShipment(
      db,
      auth.ownerUserId,
      cardId,
      shipment.trackingNumber,
    );
    if (reloaded !== null) {
      tracked = reloaded.shipment;
      publicCard = reloaded.card;
    }
  } catch (error) {
    logCaughtError('Ship24 tracker setup failed', error);
  }

  return { card: publicCard, shipment: tracked };
}

export async function removeCardShipmentHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawTrackingNumber: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const trackingNumber = parseWithSchema(
    TrackingNumberSchema,
    rawTrackingNumber,
    'Invalid tracking number',
  );
  const input = parseWithSchema(
    CardMutationMetaInputSchema,
    rawInput ?? {},
    'Invalid shipment removal payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  const { card, extra: removed } = await mutateCardInTransaction(
    db,
    auth,
    cardId,
    input.ifUpdatedAt,
    input.note,
    getNow,
    (existing, nowIso) => {
      const previous = existing.shipments.find((item) => item.trackingNumber === trackingNumber);
      if (!previous) {
        throw new AppError(404, 'SHIPMENT_NOT_FOUND', 'Shipment not found');
      }

      const nextCard: Card = {
        ...existing,
        shipments: existing.shipments.filter((item) => item.trackingNumber !== trackingNumber),
        lastTouchedAt: nowIso,
        updatedAt: nowIso,
      };

      return {
        nextCard,
        action: 'card.shipment_removed',
        diff: {
          shipment: {
            from: previous,
            to: null,
          },
        },
        extra: previous,
      };
    },
  );

  if (removed !== null) {
    try {
      await deleteShipmentIndex(db, cardId, removed);
    } catch (error) {
      logCaughtError('Shipment index delete failed', error);
    }
  }

  return { card };
}
