import type { Firestore, Query } from 'firebase-admin/firestore';
import {
  CardSchema,
  isCardDeferred,
  isDueSoon,
  isOverdue,
  type Card,
  type CardStatus,
  type EventType,
} from '@agent-kanban/shared';
import { getConfig } from '../config.js';
import { mapWithConcurrency, SCHEDULED_JOB_CONCURRENCY } from '../lib/concurrency.js';
import { AppError } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import { selectQueryFields } from '../lib/visibility.js';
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
export const DUE_SCANNER_ACTION_QUERY_LIMIT = 500;
export const DUE_SCANNER_SCAN_QUERY_LIMIT = 1000;
export const DUE_SCAN_SELECT_FIELDS = [
  'status',
  'due',
  'dueHasTime',
  'deferUntil',
  'dueSoonNotifiedAt',
  'overdueNotifiedAt',
] as const;
export const CHECK_BACK_SCAN_SELECT_FIELDS = ['status', 'checkBackNotifiedAt'] as const;

function applyQueryLimit(query: Query, maxDocs: number): Query {
  if (typeof (query as Partial<Query>).limit === 'function') {
    return query.limit(maxDocs);
  }
  return query;
}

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

  const wakeQuery = applyQueryLimit(
    selectQueryFields(
      db
        .collection('cards')
        .where('archived', '==', false)
        .where('deferUntil', '>', '')
        .where('deferUntil', '<=', nowIso),
      [],
    ),
    DUE_SCANNER_ACTION_QUERY_LIMIT,
  );

  const followUpQuery = applyQueryLimit(
    selectQueryFields(
      db
        .collection('cards')
        .where('archived', '==', false)
        .where('status', '==', 'blocked')
        .where('followUpAt', '>', '')
        .where('followUpAt', '<=', nowIso),
      [],
    ),
    DUE_SCANNER_ACTION_QUERY_LIMIT,
  );

  const checkBackQuery = applyQueryLimit(
    selectQueryFields(
      db
        .collection('cards')
        .where('archived', '==', false)
        .where('status', 'in', [...OPEN_CARD_STATUSES])
        .where('checkBackNotifiedAt', '==', null)
        .where('checkBackAt', '>', '')
        .where('checkBackAt', '<=', nowIso),
      CHECK_BACK_SCAN_SELECT_FIELDS,
    ),
    DUE_SCANNER_SCAN_QUERY_LIMIT,
  );

  // Run independent scan queries concurrently.
  const [wakeSnap, followUpSnap, checkBackSnap] = await Promise.all([
    wakeQuery.get(),
    followUpQuery.get(),
    checkBackQuery.get(),
  ]);

  // Wake elapsed snoozes BEFORE querying `due` so newly woken cards remain
  // eligible for `card.due_soon` in the same run.
  const wakeResults = await mapWithConcurrency(wakeSnap.docs, SCHEDULED_JOB_CONCURRENCY, (doc) =>
    wakeDeferredCard({
      db,
      cardId: doc.id,
      now,
      nowIso,
    }),
  );
  const unsnoozedEmitted = wakeResults.filter(Boolean).length;

  const dueUpperBoundIso = computeDueScanUpperBoundIso(now);
  const dueQuery = applyQueryLimit(
    selectQueryFields(
      db
        .collection('cards')
        .where('archived', '==', false)
        .where('status', 'in', [...OPEN_CARD_STATUSES])
        .where('overdueNotifiedAt', '==', null)
        .where('due', '>', '')
        .where('due', '<=', dueUpperBoundIso),
      DUE_SCAN_SELECT_FIELDS,
    ),
    DUE_SCANNER_SCAN_QUERY_LIMIT,
  );
  const snap = await dueQuery.get();

  const followUpResults = await mapWithConcurrency(
    followUpSnap.docs,
    SCHEDULED_JOB_CONCURRENCY,
    (doc) =>
      releaseFollowUpCard({
        db,
        cardId: doc.id,
        nowIso,
      }),
  );
  const followUpsReleased = followUpResults.filter(Boolean).length;

  let scanned = 0;
  const dueActions: Array<{
    cardId: string;
    expectedDue: string;
    eventType: Extract<EventType, 'card.due_soon' | 'card.overdue'>;
    flagField: 'dueSoonNotifiedAt' | 'overdueNotifiedAt';
    skipWhileDeferred: boolean;
  }> = [];

  for (const doc of snap.docs) {
    const raw = doc.data();
    const status = typeof raw.status === 'string' ? (raw.status as CardStatus) : undefined;
    const due = typeof raw.due === 'string' && raw.due.length > 0 ? raw.due : null;
    if (status === 'done' || due === null) {
      continue;
    }

    scanned += 1;

    const dueHasTime = Boolean(raw.dueHasTime);
    const deferUntil = typeof raw.deferUntil === 'string' ? raw.deferUntil : null;
    const dueSoonNotifiedAt = raw.dueSoonNotifiedAt ?? null;
    const overdueNotifiedAt = raw.overdueNotifiedAt ?? null;
    const dueCard = { due, dueHasTime, status, archived: false };

    if (isOverdue(dueCard, now, timezone)) {
      if (overdueNotifiedAt === null) {
        dueActions.push({
          cardId: doc.id,
          expectedDue: due,
          eventType: 'card.overdue',
          flagField: 'overdueNotifiedAt',
          skipWhileDeferred: false,
        });
      }
      continue;
    }

    if (isCardDeferred({ deferUntil }, now)) {
      continue;
    }

    if (isDueSoon(dueCard, now, timezone) && dueSoonNotifiedAt === null) {
      dueActions.push({
        cardId: doc.id,
        expectedDue: due,
        eventType: 'card.due_soon',
        flagField: 'dueSoonNotifiedAt',
        skipWhileDeferred: true,
      });
    }
  }

  const dueActionResults = await mapWithConcurrency(
    dueActions,
    SCHEDULED_JOB_CONCURRENCY,
    async (action) => {
      const emitted = await emitDueEventOnce({
        db,
        cardId: action.cardId,
        expectedDue: action.expectedDue,
        eventType: action.eventType,
        flagField: action.flagField,
        now,
        nowIso,
        timezone,
        skipWhileDeferred: action.skipWhileDeferred,
      });
      return emitted ? action.eventType : null;
    },
  );
  let dueSoonEmitted = 0;
  let overdueEmitted = 0;
  for (const emittedType of dueActionResults) {
    if (emittedType === 'card.due_soon') {
      dueSoonEmitted += 1;
    } else if (emittedType === 'card.overdue') {
      overdueEmitted += 1;
    }
  }

  // Pre-filter already-notified or done check-back cards before opening transactions;
  // emitCheckBackDueOnce still performs the authoritative check inside the transaction.
  const eligibleCheckBackDocs = checkBackSnap.docs.filter((doc) => {
    const raw = doc.data();
    return (
      raw.archived !== true && raw.status !== 'done' && (raw.checkBackNotifiedAt ?? null) === null
    );
  });

  const checkBackResults = await mapWithConcurrency(
    eligibleCheckBackDocs,
    SCHEDULED_JOB_CONCURRENCY,
    (doc) =>
      emitCheckBackDueOnce({
        db,
        cardId: doc.id,
        nowIso,
        timezone,
      }),
  );
  const checkBackDueEmitted = checkBackResults.filter(Boolean).length;

  return {
    scanned,
    dueSoonEmitted,
    overdueEmitted,
    unsnoozedEmitted,
    followUpsReleased,
    checkBackDueEmitted,
  };
}
