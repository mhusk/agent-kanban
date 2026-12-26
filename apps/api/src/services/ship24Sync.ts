import crypto from 'node:crypto';
import type { DocumentSnapshot, Firestore, Transaction } from 'firebase-admin/firestore';
import {
  CardSchema,
  CommentSchema,
  SHIP24_TRACKER_ERROR_REASON,
  SHIP24_UNTRACKED_CAP_REASON,
  SHIP24_UNTRACKED_LENGTH_REASON,
  SHIP24_UNTRACKED_UNCONFIGURED_REASON,
  ShipmentSchema,
  canSendTrackingNumber,
  planShipmentSync,
  resolvePriorityFloorWrite,
  ship24CourierCode,
  trackerCapDecision,
  type Card,
  type Ship24Snapshot,
  type Shipment,
  type ShipmentSyncPlan,
} from '@agent-kanban/shared';
import {
  completeCardHandler,
  nextMonotonicIso,
  normalizeDueWrite,
  parseStoredCard,
  presentPublicCard,
} from '../handlers/cards.js';
import { getConfig } from '../config.js';
import { getDb } from '../lib/firebase.js';
import { logCaughtError } from '../lib/errorLog.js';
import { readBoundSecret, ship24ApiKey } from '../lib/ship24Secrets.js';
import { Ship24RequestError, createShip24Client, type Ship24Client } from './ship24Client.js';
import { buildActivityEntry, computeFieldDiff, writeActivityInTransaction } from './activity.js';
import { writeEventInTransaction } from './events.js';
import type { AuthContext } from '../types/express.js';

const INDEX_COLLECTION = 'shipmentIndex';
const USAGE_COLLECTION = 'ship24Usage';
const STALE_MS = 24 * 60 * 60 * 1000;
const POLL_HTTP_LIMIT = 10;
const DELIVERED_KEY = 'delivered';

const SYSTEM_ACTOR = {
  actorType: 'system' as const,
  userId: 'system',
  agentName: 'Ship24',
  platform: 'Ship24',
};

export function shipmentTrackingSkip(input: {
  apiKeyPresent: boolean;
  trackingNumber: string;
  monthCount: number;
}): string | null {
  if (!input.apiKeyPresent) {
    return SHIP24_UNTRACKED_UNCONFIGURED_REASON;
  }
  if (!canSendTrackingNumber(input.trackingNumber)) {
    return SHIP24_UNTRACKED_LENGTH_REASON;
  }
  if (trackerCapDecision(input.monthCount) === 'untracked') {
    return SHIP24_UNTRACKED_CAP_REASON;
  }
  return null;
}

export function trackingErrorMessage(error: unknown): string {
  if (error instanceof Ship24RequestError && error.ship24Code !== null) {
    const message = `${SHIP24_TRACKER_ERROR_REASON} (${error.ship24Code})`;
    return message.length <= 200 ? message : SHIP24_TRACKER_ERROR_REASON;
  }
  return SHIP24_TRACKER_ERROR_REASON;
}

export function trackerIndexId(trackerId: string, cardId: string): string {
  return `id_${trackerId}__${cardId}`;
}

export function trackingNumberIndexId(trackingNumber: string, cardId: string): string {
  return `tn_${trackingNumber}__${cardId}`;
}

function legacyTrackerIndexId(trackerId: string): string {
  return `id_${trackerId}`;
}

function legacyTrackingNumberIndexId(trackingNumber: string): string {
  return `tn_${trackingNumber}`;
}

export function ship24MonthKey(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/**
 * Applies a sync plan onto a card.
 * A new ETA is stored as a date-only due. Stored priority floor and reason stay put.
 */
export function applyShipmentSyncToCard(
  card: Card,
  trackingNumber: string,
  plan: ShipmentSyncPlan,
  now: Date,
  timeZone: string,
): { card: Card; dueChanged: boolean } | null {
  const index = card.shipments.findIndex((item) => item.trackingNumber === trackingNumber);
  if (index < 0) {
    return null;
  }
  const shipments = card.shipments.slice();
  shipments[index] = plan.shipment;

  let due = card.due;
  let dueHasTime = card.dueHasTime;
  let dueSoonNotifiedAt = card.dueSoonNotifiedAt;
  let overdueNotifiedAt = card.overdueNotifiedAt;
  let priorityScore = card.priorityScore;
  let priorityEscalatedNotifiedAt = card.priorityEscalatedNotifiedAt;
  let dueChanged = false;

  if (plan.dueDate !== null) {
    const written = normalizeDueWrite(plan.dueDate, false);
    dueChanged = written.due !== card.due || written.dueHasTime !== card.dueHasTime;
    due = written.due;
    dueHasTime = written.dueHasTime;
    if (dueChanged) {
      dueSoonNotifiedAt = null;
      overdueNotifiedAt = null;
      const priorityWrite = resolvePriorityFloorWrite({
        storedFloor: card.priorityScore,
        storedMode: card.priorityEscalation,
        storedNotifiedAt: card.priorityEscalatedNotifiedAt,
        due: card.due,
        dueFirm: card.dueFirm,
        dueHasTime: card.dueHasTime,
        status: card.status,
        archived: card.archived,
        now,
        timeZone,
        dueChanged: true,
      });
      priorityScore = priorityWrite.priorityScore;
      priorityEscalatedNotifiedAt = priorityWrite.priorityEscalatedNotifiedAt;
    }
  }

  const nowIso = nextMonotonicIso(card.updatedAt, now);
  const touch = dueChanged || plan.comments.length > 0;
  const next = CardSchema.parse({
    ...card,
    shipments,
    due,
    dueHasTime,
    dueSoonNotifiedAt,
    overdueNotifiedAt,
    priorityScore,
    priorityEscalatedNotifiedAt,
    updatedAt: nowIso,
    lastTouchedAt: touch ? nowIso : card.lastTouchedAt,
  });
  return { card: next, dueChanged };
}

export interface AttachShip24Deps {
  readApiKey?: () => string | null;
  client?: Ship24Client;
  now?: Date;
}

export async function attachShip24Tracker(
  db: Firestore,
  cardId: string,
  shipment: Shipment,
  deps: AttachShip24Deps = {},
): Promise<Shipment> {
  const now = deps.now ?? new Date();
  await writeNumberIndex(db, cardId, shipment);
  const apiKey = deps.readApiKey ? deps.readApiKey() : readBoundSecret(ship24ApiKey);
  const monthCount = await readMonthCount(db, now);
  const skip = shipmentTrackingSkip({
    apiKeyPresent: apiKey !== null,
    trackingNumber: shipment.trackingNumber,
    monthCount,
  });
  if (skip !== null) {
    return patchShipment(db, cardId, shipment.trackingNumber, now, (current) => ({
      ...current,
      trackerId: null,
      trackingState: 'untracked',
      trackingError: skip,
    }));
  }

  const reserved = await reserveMonthlyTracker(db, now);
  if (!reserved) {
    return patchShipment(db, cardId, shipment.trackingNumber, now, (current) => ({
      ...current,
      trackerId: null,
      trackingState: 'untracked',
      trackingError: SHIP24_UNTRACKED_CAP_REASON,
    }));
  }

  try {
    const client = deps.client ?? (apiKey !== null ? createShip24Client(apiKey) : null);
    if (client === null) {
      throw new Error('Ship24 API key is not available');
    }
    const created = await client.createTracker({
      trackingNumber: shipment.trackingNumber,
      courierCode: ship24CourierCode(shipment.carrier),
    });
    return patchShipment(db, cardId, shipment.trackingNumber, now, (current) => ({
      ...current,
      trackerId: created.trackerId,
      trackingState: 'tracked',
      trackingError: null,
    }));
  } catch (error) {
    logCaughtError('Ship24 tracker was not created', error);
    await releaseMonthlyTracker(db, now);
    return patchShipment(db, cardId, shipment.trackingNumber, now, (current) => ({
      ...current,
      trackerId: null,
      trackingState: 'error',
      trackingError: trackingErrorMessage(error),
    }));
  }
}

export async function deleteShipmentIndex(
  db: Firestore,
  cardId: string,
  shipment: Shipment,
): Promise<void> {
  const scopedRefs = [
    db.collection(INDEX_COLLECTION).doc(trackingNumberIndexId(shipment.trackingNumber, cardId)),
  ];
  const legacyRefs = [
    db.collection(INDEX_COLLECTION).doc(legacyTrackingNumberIndexId(shipment.trackingNumber)),
  ];
  if (shipment.trackerId !== null) {
    scopedRefs.push(
      db.collection(INDEX_COLLECTION).doc(trackerIndexId(shipment.trackerId, cardId)),
    );
    legacyRefs.push(db.collection(INDEX_COLLECTION).doc(legacyTrackerIndexId(shipment.trackerId)));
  }

  await db.runTransaction(async (tx) => {
    const legacySnaps = await Promise.all(legacyRefs.map((ref) => tx.get(ref)));
    for (const ref of scopedRefs) {
      tx.delete(ref);
    }
    for (let index = 0; index < legacyRefs.length; index += 1) {
      const snap = legacySnaps[index];
      const ref = legacyRefs[index];
      if (snap?.exists && ref !== undefined && snap.data()?.cardId === cardId) {
        tx.delete(ref);
      }
    }
  });
}

export interface ApplyShip24Deps {
  timeZone?: string;
  now?: Date;
}

export async function applyShip24Snapshot(
  db: Firestore,
  snapshot: Ship24Snapshot,
  deps: ApplyShip24Deps = {},
): Promise<'applied' | 'missing' | 'noop'> {
  const locations = await locateShipments(db, snapshot);
  if (locations.length === 0) {
    return 'missing';
  }
  const now = deps.now ?? new Date();
  const timeZone = deps.timeZone ?? getConfig().householdTimezone;

  let applied = false;
  let nooped = false;
  let firstError: unknown = null;

  for (const located of locations) {
    try {
      const result = await applyShip24SnapshotToCard(db, located, snapshot, now, timeZone);
      if (result === 'applied') {
        applied = true;
      } else if (result === 'noop') {
        nooped = true;
      }
    } catch (error) {
      if (firstError === null) {
        firstError = error;
      }
      logCaughtError('Ship24 snapshot fan-out failed for card', error);
    }
  }

  if (firstError !== null) {
    throw firstError;
  }
  if (applied) {
    return 'applied';
  }
  if (nooped) {
    return 'noop';
  }
  return 'missing';
}

async function applyShip24SnapshotToCard(
  db: Firestore,
  located: { cardId: string; trackingNumber: string },
  snapshot: Ship24Snapshot,
  now: Date,
  timeZone: string,
): Promise<'applied' | 'missing' | 'noop'> {
  const outcome = await db.runTransaction(async (tx) => {
    const cardRef = db.collection('cards').doc(located.cardId);
    const snap = await tx.get(cardRef);
    if (!snap.exists) {
      return { kind: 'missing' as const };
    }
    const existing = parseStoredCard(snap.id, snap.data() ?? {});
    const shipment = existing.shipments.find(
      (item) =>
        (snapshot.trackerId !== null && item.trackerId === snapshot.trackerId) ||
        item.trackingNumber === located.trackingNumber,
    );
    if (shipment === undefined) {
      return { kind: 'missing' as const };
    }

    const legacyRefs = [
      db.collection(INDEX_COLLECTION).doc(legacyTrackingNumberIndexId(shipment.trackingNumber)),
    ];
    if (shipment.trackerId !== null) {
      legacyRefs.push(
        db.collection(INDEX_COLLECTION).doc(legacyTrackerIndexId(shipment.trackerId)),
      );
    }
    const legacySnaps = await Promise.all(legacyRefs.map((ref) => tx.get(ref)));

    const nowIso = nextMonotonicIso(existing.updatedAt, now);
    const plan = planShipmentSync(shipment, snapshot, nowIso);
    if (!plan.changed) {
      return { kind: 'noop' as const };
    }
    const patched = applyShipmentSyncToCard(existing, shipment.trackingNumber, plan, now, timeZone);
    if (patched === null) {
      return { kind: 'missing' as const };
    }

    let nextCard = patched.card;
    let commentCount = nextCard.commentCount;
    for (const text of plan.comments) {
      commentCount += 1;
      const comment = CommentSchema.parse({
        id: `cmt-${crypto.randomUUID()}`,
        cardId: nextCard.id,
        actorType: 'system',
        actorId: 'system',
        agentName: 'Ship24',
        platform: 'Ship24',
        text,
        mentions: [],
        mentionedAgentConnectionIds: [],
        createdAt: nextCard.updatedAt,
      });
      tx.set(cardRef.collection('comments').doc(comment.id), comment);
      writeActivityInTransaction(
        tx,
        db,
        buildActivityEntry({
          cardId: nextCard.id,
          visibleToUserIds: nextCard.visibleToUserIds,
          auth: SYSTEM_ACTOR,
          action: 'card.commented',
          diff: {
            comment: {
              from: null,
              to: {
                id: comment.id,
                text: comment.text,
                mentions: [],
                mentionedAgentConnectionIds: [],
              },
            },
          },
          createdAt: nextCard.updatedAt,
        }),
      );
      nextCard = CardSchema.parse({ ...nextCard, commentCount });
      writeEventInTransaction(tx, db, {
        type: 'card.commented',
        card: nextCard,
        auth: SYSTEM_ACTOR,
        payload: {
          commentId: comment.id,
          text: comment.text,
          mentions: [],
          mentionedAgentConnectionIds: [],
        },
        createdAt: nextCard.updatedAt,
      });
    }

    if (patched.dueChanged) {
      const diff = computeFieldDiff(existing, nextCard, ['due', 'dueHasTime']);
      writeActivityInTransaction(
        tx,
        db,
        buildActivityEntry({
          cardId: nextCard.id,
          visibleToUserIds: nextCard.visibleToUserIds,
          auth: SYSTEM_ACTOR,
          action: 'card.updated',
          diff,
          createdAt: nextCard.updatedAt,
        }),
      );
      writeEventInTransaction(tx, db, {
        type: 'card.updated',
        card: nextCard,
        auth: SYSTEM_ACTOR,
        payload: { due: nextCard.due, dueHasTime: nextCard.dueHasTime },
        createdAt: nextCard.updatedAt,
      });
    }

    tx.set(cardRef, nextCard);
    writeShipmentIndex(tx, db, nextCard.id, plan.shipment);
    for (let index = 0; index < legacyRefs.length; index += 1) {
      const legacySnap = legacySnaps[index];
      const legacyRef = legacyRefs[index];
      if (
        legacySnap?.exists &&
        legacyRef !== undefined &&
        legacySnap.data()?.cardId === nextCard.id
      ) {
        tx.delete(legacyRef);
      }
    }
    return {
      kind: 'applied' as const,
      complete: plan.complete,
      card: nextCard,
      trackingNumber: shipment.trackingNumber,
    };
  });

  if (outcome.kind !== 'applied' || !outcome.complete) {
    return outcome.kind;
  }

  try {
    await completeCardHandler(
      systemAuth(outcome.card),
      outcome.card.id,
      { note: `Delivered: ${outcome.trackingNumber}` },
      { db, now: () => now, householdTimezone: timeZone },
    );
  } catch (error) {
    logCaughtError('Ship24 delivery completion failed', error);
    await clearHandledKey(db, outcome.card.id, outcome.trackingNumber, DELIVERED_KEY, now);
    throw error;
  }
  return 'applied';
}

export interface Ship24PollDeps {
  db?: Firestore;
  readApiKey?: () => string | null;
  client?: Ship24Client;
  timeZone?: string;
}

export async function runShip24Poll(
  now: Date = new Date(),
  deps: Ship24PollDeps = {},
): Promise<{ checked: number; refreshed: number }> {
  const db = deps.db ?? getDb();
  const apiKey = deps.readApiKey ? deps.readApiKey() : readBoundSecret(ship24ApiKey);
  if (apiKey === null || apiKey.length === 0) {
    logCaughtError('Ship24 poll skipped', new Error('Ship24 API key is not available'));
    return { checked: 0, refreshed: 0 };
  }
  const client = deps.client ?? createShip24Client(apiKey);
  const cutoff = now.getTime() - STALE_MS;
  const snap = await db.collection(INDEX_COLLECTION).where('active', '==', true).limit(40).get();
  const sortedStale = snap.docs
    .map((doc) => ({ id: doc.id, data: doc.data() }))
    .filter((row) => {
      const trackerId = row.data.trackerId;
      if (typeof trackerId !== 'string' || trackerId.length === 0) {
        return false;
      }
      const lastSyncedAt = row.data.lastSyncedAt;
      if (typeof lastSyncedAt !== 'string') {
        return true;
      }
      const parsed = Date.parse(lastSyncedAt);
      return !Number.isFinite(parsed) || parsed <= cutoff;
    })
    .sort((left, right) => {
      const leftMs = Date.parse(String(left.data.lastSyncedAt ?? ''));
      const rightMs = Date.parse(String(right.data.lastSyncedAt ?? ''));
      return (Number.isFinite(leftMs) ? leftMs : 0) - (Number.isFinite(rightMs) ? rightMs : 0);
    });

  const seenTrackers = new Set<string>();
  const staleTrackerIds: string[] = [];
  for (const row of sortedStale) {
    const trackerId = row.data.trackerId;
    if (typeof trackerId !== 'string' || seenTrackers.has(trackerId)) {
      continue;
    }
    seenTrackers.add(trackerId);
    staleTrackerIds.push(trackerId);
    if (staleTrackerIds.length >= POLL_HTTP_LIMIT) {
      break;
    }
  }

  let refreshed = 0;
  for (const trackerId of staleTrackerIds) {
    try {
      const snapshot = await client.getTrackerResults(trackerId);
      if (snapshot === null) {
        continue;
      }
      await applyShip24Snapshot(db, snapshot, {
        now,
        ...(deps.timeZone ? { timeZone: deps.timeZone } : {}),
      });
      refreshed += 1;
    } catch (error) {
      logCaughtError('Ship24 poll refresh failed', error);
    }
  }
  return { checked: staleTrackerIds.length, refreshed };
}

async function readMonthCount(db: Firestore, now: Date): Promise<number> {
  const snap = await db.collection(USAGE_COLLECTION).doc(ship24MonthKey(now)).get();
  return countFromSnap(snap);
}

async function reserveMonthlyTracker(db: Firestore, now: Date): Promise<boolean> {
  const ref = db.collection(USAGE_COLLECTION).doc(ship24MonthKey(now));
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const count = countFromSnap(snap);
    if (trackerCapDecision(count) === 'untracked') {
      return false;
    }
    tx.set(ref, { count: count + 1, updatedAt: now.toISOString() }, { merge: true });
    return true;
  });
}

async function releaseMonthlyTracker(db: Firestore, now: Date): Promise<void> {
  const ref = db.collection(USAGE_COLLECTION).doc(ship24MonthKey(now));
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const count = countFromSnap(snap);
      tx.set(ref, { count: Math.max(0, count - 1), updatedAt: now.toISOString() }, { merge: true });
    });
  } catch (error) {
    logCaughtError('Ship24 tracker count release failed', error);
  }
}

function countFromSnap(snap: DocumentSnapshot): number {
  if (!snap.exists) {
    return 0;
  }
  const count = snap.data()?.count;
  if (typeof count === 'number' && Number.isInteger(count) && count >= 0) {
    return count;
  }
  return 0;
}

async function writeNumberIndex(db: Firestore, cardId: string, shipment: Shipment): Promise<void> {
  await db
    .collection(INDEX_COLLECTION)
    .doc(trackingNumberIndexId(shipment.trackingNumber, cardId))
    .set(indexRecord(cardId, shipment), { merge: true });
}

function writeShipmentIndex(
  tx: Transaction,
  db: Firestore,
  cardId: string,
  shipment: Shipment,
): void {
  const record = indexRecord(cardId, shipment);
  tx.set(
    db.collection(INDEX_COLLECTION).doc(trackingNumberIndexId(shipment.trackingNumber, cardId)),
    record,
    {
      merge: true,
    },
  );
  if (shipment.trackerId !== null) {
    tx.set(
      db.collection(INDEX_COLLECTION).doc(trackerIndexId(shipment.trackerId, cardId)),
      record,
      {
        merge: true,
      },
    );
  }
}

function indexRecord(
  cardId: string,
  shipment: Shipment,
): {
  cardId: string;
  trackingNumber: string;
  trackerId: string | null;
  active: boolean;
  lastSyncedAt: string | null;
} {
  const delivered = shipment.status === 'delivered' || shipment.statusMilestone === 'delivered';
  return {
    cardId,
    trackingNumber: shipment.trackingNumber,
    trackerId: shipment.trackerId,
    active: shipment.trackingState === 'tracked' && shipment.trackerId !== null && !delivered,
    lastSyncedAt: shipment.lastSyncedAt,
  };
}

async function patchShipment(
  db: Firestore,
  cardId: string,
  trackingNumber: string,
  now: Date,
  mutate: (shipment: Shipment) => Shipment,
): Promise<Shipment> {
  const cardRef = db.collection('cards').doc(cardId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    if (!snap.exists) {
      throw new Error('Card missing during shipment tracking update');
    }
    const card = parseStoredCard(snap.id, snap.data() ?? {});
    const current = card.shipments.find((item) => item.trackingNumber === trackingNumber);
    if (current === undefined) {
      throw new Error('Shipment missing during tracking update');
    }
    const nextShipment = ShipmentSchema.parse(mutate(current));
    const nextCard = CardSchema.parse({
      ...card,
      shipments: card.shipments.map((item) =>
        item.trackingNumber === trackingNumber ? nextShipment : item,
      ),
      updatedAt: nextMonotonicIso(card.updatedAt, now),
    });
    tx.set(cardRef, nextCard);
    writeShipmentIndex(tx, db, cardId, nextShipment);
    return nextShipment;
  });
}

const LOCATE_LIMIT = 50;

async function locateShipments(
  db: Firestore,
  snapshot: Ship24Snapshot,
): Promise<Array<{ cardId: string; trackingNumber: string }>> {
  const indexCollection = db.collection(INDEX_COLLECTION);
  const matched = new Map<string, { cardId: string; trackingNumber: string }>();
  const addData = (data: unknown): void => {
    const location = readLocation(data);
    if (location !== null) {
      matched.set(`${location.cardId}\0${location.trackingNumber}`, location);
    }
  };

  const tasks: Array<Promise<void>> = [];

  if (snapshot.trackerId !== null) {
    const trackerId = snapshot.trackerId;
    tasks.push(
      indexCollection
        .where('trackerId', '==', trackerId)
        .limit(LOCATE_LIMIT)
        .get()
        .then((snap) => {
          for (const doc of snap.docs) {
            addData(doc.data());
          }
        }),
    );
    tasks.push(
      indexCollection
        .doc(legacyTrackerIndexId(trackerId))
        .get()
        .then((snap) => {
          if (snap.exists) {
            addData(snap.data());
          }
        }),
    );
  }

  if (snapshot.trackingNumber !== null) {
    const trackingNumber = snapshot.trackingNumber;
    tasks.push(
      indexCollection
        .where('trackingNumber', '==', trackingNumber)
        .limit(LOCATE_LIMIT)
        .get()
        .then((snap) => {
          for (const doc of snap.docs) {
            addData(doc.data());
          }
        }),
    );
    tasks.push(
      indexCollection
        .doc(legacyTrackingNumberIndexId(trackingNumber))
        .get()
        .then((snap) => {
          if (snap.exists) {
            addData(snap.data());
          }
        }),
    );
  }

  await Promise.all(tasks);
  return [...matched.values()];
}

function readLocation(data: unknown): {
  cardId: string;
  trackingNumber: string;
} | null {
  if (typeof data !== 'object' || data === null) {
    return null;
  }
  const record = data as Record<string, unknown>;
  const cardId = record.cardId;
  const trackingNumber = record.trackingNumber;
  if (typeof cardId !== 'string' || typeof trackingNumber !== 'string') {
    return null;
  }
  return { cardId, trackingNumber };
}

async function clearHandledKey(
  db: Firestore,
  cardId: string,
  trackingNumber: string,
  key: string,
  now: Date,
): Promise<void> {
  try {
    await patchShipment(db, cardId, trackingNumber, now, (current) => ({
      ...current,
      handledKeys: current.handledKeys.filter((item) => item !== key),
    }));
  } catch (error) {
    logCaughtError('Ship24 delivery flag reset failed', error);
  }
}

function systemAuth(card: Card): AuthContext {
  const ownerUserId = card.visibleToUserIds[0];
  if (ownerUserId === undefined) {
    throw new Error('Card has no visible user');
  }
  return {
    userId: 'system',
    ownerUserId,
    role: 'member',
    actorType: 'system',
    displayName: 'Ship24',
    handle: 'ship24',
    email: 'ship24@example.test',
    workosUserId: null,
    agentName: 'Ship24',
    platform: 'Ship24',
  };
}

export async function reloadPublicShipment(
  db: Firestore,
  ownerUserId: string,
  cardId: string,
  trackingNumber: string,
): Promise<{ card: Awaited<ReturnType<typeof presentPublicCard>>; shipment: Shipment } | null> {
  const snap = await db.collection('cards').doc(cardId).get();
  if (!snap.exists) {
    return null;
  }
  const stored = parseStoredCard(snap.id, snap.data() ?? {});
  const shipment = stored.shipments.find((item) => item.trackingNumber === trackingNumber);
  if (shipment === undefined) {
    return null;
  }
  return {
    card: await presentPublicCard(db, ownerUserId, stored),
    shipment,
  };
}
