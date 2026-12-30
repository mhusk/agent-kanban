import type { Firestore } from 'firebase-admin/firestore';
import {
  CardSchema,
  isCardDeferred,
  isDueSoon,
  isOverdue,
  type Card,
  type EventType,
} from '@agent-kanban/shared';
import { getConfig } from '../config.js';
import { AppError } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import { buildActivityEntry, writeActivityInTransaction } from '../services/activity.js';
import { writeEventInTransaction } from '../services/events.js';

const SYSTEM_EVENT_AUTH = {
  actorType: 'system' as const,
  userId: 'system',
};

const OPEN_CARD_STATUSES = ['todo', 'doing', 'blocked'] as const;

export interface DueScannerDeps {
  db?: Firestore;
}

export interface DueScannerResult {
  scanned: number;
  dueSoonEmitted: number;
  overdueEmitted: number;
  unsnoozedEmitted: number;
  followUpsReleased: number;
  checkBackDueEmitted: number;
}

function parseStoredCard(id: string, rawData: Record<string, unknown>): Card {
  const parsed = CardSchema.safeParse({
    ...rawData,
    id,
  });
  if (!parsed.success) {
    throw new AppError(
      500,
      'INVALID_CARD_RECORD',
      `Stored card "${id}" failed schema validation during due scan`,
    );
  }
  return parsed.data;
}

async function emitDueEventOnce(params: {
  db: Firestore;
  cardId: string;
  expectedDue: string;
  eventType: Extract<EventType, 'card.due_soon' | 'card.overdue'>;
  flagField: 'dueSoonNotifiedAt' | 'overdueNotifiedAt';
  now: Date;
  nowIso: string;
  timezone: string;
  skipWhileDeferred: boolean;
}): Promise<boolean> {
  const cardRef = params.db.collection('cards').doc(params.cardId);

  return params.db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    if (!snap.exists) {
      return false;
    }

    const latest = parseStoredCard(snap.id, snap.data() ?? {});
    if (
      latest.archived ||
      latest.status === 'done' ||
      latest.due === null ||
      latest.due !== params.expectedDue
    ) {
      return false;
    }

    if (params.skipWhileDeferred && isCardDeferred(latest, params.now)) {
      return false;
    }

    if (latest[params.flagField] !== null) {
      return false;
    }

    const updatedCard: Card = {
      ...latest,
      [params.flagField]: params.nowIso,
    };

    tx.update(cardRef, { [params.flagField]: params.nowIso });
    writeEventInTransaction(tx, params.db, {
      type: params.eventType,
      card: updatedCard,
      auth: SYSTEM_EVENT_AUTH,
      payload: {
        due: updatedCard.due,
        dueFirm: updatedCard.dueFirm,
        dueHasTime: updatedCard.dueHasTime,
      },
      timezone: params.timezone,
      createdAt: params.nowIso,
    });

    return true;
  });
}

/**
 * Clears an elapsed snooze once per cycle and emits `card.unsnoozed`.
 * A concurrent scanner that already cleared `deferUntil` writes nothing.
 */
async function wakeDeferredCard(params: {
  db: Firestore;
  cardId: string;
  now: Date;
  nowIso: string;
}): Promise<boolean> {
  const cardRef = params.db.collection('cards').doc(params.cardId);

  return params.db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    if (!snap.exists) {
      return false;
    }

    const latest = parseStoredCard(snap.id, snap.data() ?? {});
    if (latest.archived || latest.deferUntil === null || isCardDeferred(latest, params.now)) {
      return false;
    }

    const previousDeferUntil = latest.deferUntil;
    const clearCanonical =
      latest.nextActionReason === 'deferred' || latest.nextActionAt === latest.deferUntil;
    const updatedCard: Card = {
      ...latest,
      deferUntil: null,
      ...(clearCanonical ? { nextActionAt: null, nextActionReason: null } : {}),
      enteredStatusAt: params.nowIso,
      updatedAt: params.nowIso,
    };

    tx.update(cardRef, {
      deferUntil: null,
      ...(clearCanonical ? { nextActionAt: null, nextActionReason: null } : {}),
      enteredStatusAt: params.nowIso,
      updatedAt: params.nowIso,
    });
    writeEventInTransaction(tx, params.db, {
      type: 'card.unsnoozed',
      card: updatedCard,
      auth: SYSTEM_EVENT_AUTH,
      payload: {
        previousDeferUntil,
        ...(clearCanonical ? { previousNextActionAt: latest.nextActionAt } : {}),
      },
      createdAt: params.nowIso,
    });

    return true;
  });
}

/**
 * Moves an elapsed blocked follow-up to To-Do once and emits `card.follow_up_due`.
 * A card that is no longer blocked, or whose follow-up is still ahead, is left alone.
 */
async function releaseFollowUpCard(params: {
  db: Firestore;
  cardId: string;
  nowIso: string;
}): Promise<boolean> {
  const cardRef = params.db.collection('cards').doc(params.cardId);

  return params.db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    if (!snap.exists) {
      return false;
    }

    const latest = parseStoredCard(snap.id, snap.data() ?? {});
    if (
      latest.archived ||
      latest.status !== 'blocked' ||
      latest.followUpAt === null ||
      Date.parse(latest.followUpAt) > Date.parse(params.nowIso)
    ) {
      return false;
    }

    const previousFollowUpAt = latest.followUpAt;
    const clearCanonical =
      latest.nextActionReason === 'follow_up' || latest.nextActionAt === latest.followUpAt;
    const updatedCard: Card = {
      ...latest,
      status: 'todo',
      followUpAt: null,
      ...(clearCanonical ? { nextActionAt: null, nextActionReason: null } : {}),
      enteredStatusAt: params.nowIso,
      lastTouchedAt: params.nowIso,
      updatedAt: params.nowIso,
    };
    const diff: Record<string, { from: unknown; to: unknown }> = {
      status: { from: latest.status, to: updatedCard.status },
      followUpAt: { from: previousFollowUpAt, to: null },
      ...(clearCanonical
        ? {
            nextActionAt: { from: latest.nextActionAt, to: null },
            nextActionReason: { from: latest.nextActionReason, to: null },
          }
        : {}),
    };

    tx.update(cardRef, {
      status: 'todo',
      followUpAt: null,
      ...(clearCanonical ? { nextActionAt: null, nextActionReason: null } : {}),
      enteredStatusAt: params.nowIso,
      lastTouchedAt: params.nowIso,
      updatedAt: params.nowIso,
    });
    writeActivityInTransaction(
      tx,
      params.db,
      buildActivityEntry({
        cardId: updatedCard.id,
        visibleToUserIds: updatedCard.visibleToUserIds,
        auth: SYSTEM_EVENT_AUTH,
        action: 'card.status_changed',
        diff,
        createdAt: params.nowIso,
      }),
    );
    writeEventInTransaction(tx, params.db, {
      type: 'card.follow_up_due',
      card: updatedCard,
      auth: SYSTEM_EVENT_AUTH,
      payload: {
        previousFollowUpAt,
        ...(clearCanonical ? { previousNextActionAt: latest.nextActionAt } : {}),
        fromStatus: 'blocked',
        toStatus: 'todo',
      },
      createdAt: params.nowIso,
    });

    return true;
  });
}

/**
 * Emits `card.check_back_due` once per `checkBackAt` value when the check-back time
 * has arrived, without modifying the card's status.
 */
async function emitCheckBackDueOnce(params: {
  db: Firestore;
  cardId: string;
  nowIso: string;
  timezone: string;
}): Promise<boolean> {
  const cardRef = params.db.collection('cards').doc(params.cardId);

  return params.db.runTransaction(async (tx) => {
    const snap = await tx.get(cardRef);
    if (!snap.exists) {
      return false;
    }

    const latest = parseStoredCard(snap.id, snap.data() ?? {});
    if (
      latest.archived ||
      latest.status === 'done' ||
      latest.checkBackAt === null ||
      Date.parse(latest.checkBackAt) > Date.parse(params.nowIso) ||
      latest.checkBackNotifiedAt !== null
    ) {
      return false;
    }

    const updatedCard: Card = {
      ...latest,
      checkBackNotifiedAt: params.nowIso,
    };

    tx.update(cardRef, { checkBackNotifiedAt: params.nowIso });
    writeEventInTransaction(tx, params.db, {
      type: 'card.check_back_due',
      card: updatedCard,
      auth: SYSTEM_EVENT_AUTH,
      payload: {
        waitingOn: updatedCard.waitingOn,
        checkBackAt: updatedCard.checkBackAt,
        nextActionAt: updatedCard.nextActionAt,
        nextActionReason: updatedCard.nextActionReason,
      },
      timezone: params.timezone,
      createdAt: params.nowIso,
    });

    return true;
  });
}

export const DUE_SCAN_LOOKAHEAD_DAYS = 4;

/**
 * Computes an inclusive ISO upper bound for the `due` scan query.
 * Four days safely covers the 2-day due-soon window across all IANA timezones
 * (UTC-12 to UTC+14), DST transitions, date-only `YYYY-MM-DD`, legacy midnight UTC,
 * and explicit-offset timestamps while skipping far-future dated cards.
 */
export function computeDueScanUpperBoundIso(now: Date): string {
  return new Date(now.getTime() + DUE_SCAN_LOOKAHEAD_DAYS * 86_400_000).toISOString();
}

/**
 * Wakes elapsed snoozes, releases elapsed blocked follow-ups, then scans open
 * non-archived cards with a `due` value within the lookahead window.
 * Emits `card.due_soon` (within 2 days) and `card.overdue` (past due) at most once
 * per due cycle. Deferred cards skip `card.due_soon` until they wake, and still
 * emit `card.overdue` when actually overdue.
 */
export async function runDueScanner(
  now: Date = new Date(),
  tz?: string,
  deps: DueScannerDeps = {},
): Promise<DueScannerResult> {
  const db = deps.db ?? getDb();
  const timezone = tz ?? getConfig().householdTimezone;
  const nowIso = now.toISOString();

  const wakeSnap = await db
    .collection('cards')
    .where('archived', '==', false)
    .where('deferUntil', '>', '')
    .where('deferUntil', '<=', nowIso)
    .get();

  let unsnoozedEmitted = 0;
  for (const doc of wakeSnap.docs) {
    const woke = await wakeDeferredCard({
      db,
      cardId: doc.id,
      now,
      nowIso,
    });
    if (woke) {
      unsnoozedEmitted += 1;
    }
  }

  const followUpSnap = await db
    .collection('cards')
    .where('archived', '==', false)
    .where('status', '==', 'blocked')
    .where('followUpAt', '>', '')
    .where('followUpAt', '<=', nowIso)
    .get();

  let followUpsReleased = 0;
  for (const doc of followUpSnap.docs) {
    const released = await releaseFollowUpCard({
      db,
      cardId: doc.id,
      nowIso,
    });
    if (released) {
      followUpsReleased += 1;
    }
  }

  const dueUpperBoundIso = computeDueScanUpperBoundIso(now);
  const snap = await db
    .collection('cards')
    .where('archived', '==', false)
    .where('status', 'in', [...OPEN_CARD_STATUSES])
    .where('overdueNotifiedAt', '==', null)
    .where('due', '>', '')
    .where('due', '<=', dueUpperBoundIso)
    .get();

  let scanned = 0;
  let dueSoonEmitted = 0;
  let overdueEmitted = 0;

  for (const doc of snap.docs) {
    const card = parseStoredCard(doc.id, doc.data());
    if (card.status === 'done' || card.due === null) {
      continue;
    }

    scanned += 1;

    if (isOverdue(card, now, timezone)) {
      if (card.overdueNotifiedAt === null) {
        const emitted = await emitDueEventOnce({
          db,
          cardId: card.id,
          expectedDue: card.due,
          eventType: 'card.overdue',
          flagField: 'overdueNotifiedAt',
          now,
          nowIso,
          timezone,
          skipWhileDeferred: false,
        });
        if (emitted) {
          overdueEmitted += 1;
        }
      }
      continue;
    }

    if (isCardDeferred(card, now)) {
      continue;
    }

    if (isDueSoon(card, now, timezone) && card.dueSoonNotifiedAt === null) {
      const emitted = await emitDueEventOnce({
        db,
        cardId: card.id,
        expectedDue: card.due,
        eventType: 'card.due_soon',
        flagField: 'dueSoonNotifiedAt',
        now,
        nowIso,
        timezone,
        skipWhileDeferred: true,
      });
      if (emitted) {
        dueSoonEmitted += 1;
      }
    }
  }

  const checkBackSnap = await db
    .collection('cards')
    .where('archived', '==', false)
    .where('status', 'in', [...OPEN_CARD_STATUSES])
    .where('checkBackNotifiedAt', '==', null)
    .where('checkBackAt', '>', '')
    .where('checkBackAt', '<=', nowIso)
    .get();

  let checkBackDueEmitted = 0;
  for (const doc of checkBackSnap.docs) {
    const card = parseStoredCard(doc.id, doc.data());
    if (
      card.archived ||
      card.status === 'done' ||
      card.checkBackAt === null ||
      card.checkBackNotifiedAt !== null
    ) {
      continue;
    }

    const emitted = await emitCheckBackDueOnce({
      db,
      cardId: card.id,
      nowIso,
      timezone,
    });
    if (emitted) {
      checkBackDueEmitted += 1;
    }
  }

  return {
    scanned,
    dueSoonEmitted,
    overdueEmitted,
    unsnoozedEmitted,
    followUpsReleased,
    checkBackDueEmitted,
  };
}
