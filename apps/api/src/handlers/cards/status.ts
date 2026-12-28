import {
  ArchiveCardInputSchema,
  CardSchema,
  ChangeCardStatusInputSchema,
  EntityIdSchema,
  RescoreCardInputSchema,
  resolveCardWaitingOnWrite,
  type PublicCard,
} from '@agent-kanban/shared';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import { loadVisibleCardInTransaction } from '../../lib/visibility.js';
import {
  buildActivityEntry,
  computeFieldDiff,
  writeActivityInTransaction,
} from '../../services/activity.js';
import { writeEventInTransaction } from '../../services/events.js';
import type { AuthContext } from '../../types/express.js';
import { nextMonotonicIso, resolveResurfaceWriteOrThrow, type HandlerDeps } from './deps.js';
import { presentPublicCard } from './presenters.js';
import { resolveSortOrder } from './sorting.js';

export async function changeCardStatusHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(
    ChangeCardStatusInputSchema,
    rawInput,
    'Invalid status transition payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());
  const tz = deps.householdTimezone ?? getConfig().householdTimezone;
  let readNow = getNow();

  const updated = await db.runTransaction(async (tx) => {
    const { cardRef, card: existing } = await loadVisibleCardInTransaction(
      tx,
      db,
      auth.ownerUserId,
      cardId,
    );

    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== existing.updatedAt) {
      throw new AppError(409, 'CONFLICT', 'Card was modified concurrently', {
        expectedUpdatedAt: input.ifUpdatedAt,
        actualUpdatedAt: existing.updatedAt,
      });
    }

    readNow = getNow();
    const nowIso = nextMonotonicIso(existing.updatedAt, readNow);
    const statusChanged = input.status !== existing.status;
    const waitingOn = resolveCardWaitingOnWrite({
      input: undefined,
      existing: existing.waitingOn,
      status: input.status,
      archived: existing.archived,
      nowIso,
    });
    const resurface = resolveResurfaceWriteOrThrow({
      status: input.status,
      previousStatus: existing.status,
      archived: existing.archived,
      waitingOn,
      existing: {
        nextActionAt: existing.nextActionAt,
        nextActionReason: existing.nextActionReason,
        checkBackNotifiedAt: existing.checkBackNotifiedAt,
      },
      now: readNow,
      timeZone: tz,
    });

    const nextCard = CardSchema.parse({
      ...existing,
      status: input.status,
      sortOrder: resolveSortOrder({
        existing: existing.sortOrder,
        explicit: undefined,
        statusChanged,
        archived: false,
      }),
      nextActionAt: resurface.nextActionAt,
      nextActionReason: resurface.nextActionReason,
      deferUntil: resurface.deferUntil,
      followUpAt: resurface.followUpAt,
      checkBackAt: resurface.checkBackAt,
      actionableFrom: resurface.actionableFrom,
      checkBackNotifiedAt: resurface.checkBackChanged ? null : existing.checkBackNotifiedAt,
      waitingOn,
      enteredStatusAt: statusChanged ? nowIso : existing.enteredStatusAt,
      lastTouchedAt: nowIso,
      updatedAt: nowIso,
    });

    const diff = computeFieldDiff(existing, nextCard, [
      'status',
      'sortOrder',
      'nextActionAt',
      'nextActionReason',
      'deferUntil',
      'followUpAt',
      'checkBackAt',
      'actionableFrom',
      'waitingOn',
    ]);
    const activity = buildActivityEntry({
      cardId: nextCard.id,
      visibleToUserIds: nextCard.visibleToUserIds,
      auth,
      action: 'card.status_changed',
      diff,
      note: input.note ?? null,
      createdAt: nowIso,
    });

    tx.set(cardRef, nextCard);
    writeActivityInTransaction(tx, db, activity);
    writeEventInTransaction(tx, db, {
      type: 'card.status_changed',
      card: nextCard,
      auth,
      payload: {
        fromStatus: existing.status,
        toStatus: nextCard.status,
      },
      note: input.note ?? null,
      timezone: tz,
      createdAt: nowIso,
    });

    return nextCard;
  });

  return {
    card: await presentPublicCard(db, auth.ownerUserId, updated, { now: readNow, timeZone: tz }),
  };
}

export async function archiveCardHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(ArchiveCardInputSchema, rawInput ?? {}, 'Invalid archive payload');
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());
  const tz = deps.householdTimezone ?? getConfig().householdTimezone;
  let readNow = getNow();

  const updated = await db.runTransaction(async (tx) => {
    const { cardRef, card: existing } = await loadVisibleCardInTransaction(
      tx,
      db,
      auth.ownerUserId,
      cardId,
    );

    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== existing.updatedAt) {
      throw new AppError(409, 'CONFLICT', 'Card was modified concurrently', {
        expectedUpdatedAt: input.ifUpdatedAt,
        actualUpdatedAt: existing.updatedAt,
      });
    }

    readNow = getNow();
    const nowIso = nextMonotonicIso(existing.updatedAt, readNow);
    const archiving = input.archived === true;
    const waitingOn = resolveCardWaitingOnWrite({
      input: undefined,
      existing: existing.waitingOn,
      status: existing.status,
      archived: input.archived,
      nowIso,
    });
    const resurface = resolveResurfaceWriteOrThrow({
      status: existing.status,
      previousStatus: existing.status,
      archived: input.archived,
      waitingOn,
      existing: {
        nextActionAt: existing.nextActionAt,
        nextActionReason: existing.nextActionReason,
        checkBackNotifiedAt: existing.checkBackNotifiedAt,
      },
      now: readNow,
      timeZone: tz,
    });

    const nextCard = CardSchema.parse({
      ...existing,
      archived: input.archived,
      pinned: archiving ? false : existing.pinned,
      sortOrder: resolveSortOrder({
        existing: existing.sortOrder,
        explicit: undefined,
        statusChanged: false,
        archived: archiving,
      }),
      nextActionAt: resurface.nextActionAt,
      nextActionReason: resurface.nextActionReason,
      deferUntil: resurface.deferUntil,
      followUpAt: resurface.followUpAt,
      checkBackAt: resurface.checkBackAt,
      actionableFrom: resurface.actionableFrom,
      checkBackNotifiedAt: resurface.checkBackChanged ? null : existing.checkBackNotifiedAt,
      waitingOn,
      lastTouchedAt: nowIso,
      updatedAt: nowIso,
    });

    const diff = computeFieldDiff(existing, nextCard, [
      'archived',
      'pinned',
      'sortOrder',
      'nextActionAt',
      'nextActionReason',
      'deferUntil',
      'followUpAt',
      'checkBackAt',
      'actionableFrom',
      'waitingOn',
    ]);
    const activity = buildActivityEntry({
      cardId: nextCard.id,
      visibleToUserIds: nextCard.visibleToUserIds,
      auth,
      action: input.archived ? 'card.archived' : 'card.unarchived',
      diff,
      note: input.note ?? null,
      createdAt: nowIso,
    });

    tx.set(cardRef, nextCard);
    writeActivityInTransaction(tx, db, activity);
    writeEventInTransaction(tx, db, {
      type: 'card.updated',
      card: nextCard,
      auth,
      payload: { archived: nextCard.archived },
      note: input.note ?? null,
      timezone: tz,
      createdAt: nowIso,
    });

    return nextCard;
  });

  return {
    card: await presentPublicCard(db, auth.ownerUserId, updated, { now: readNow, timeZone: tz }),
  };
}

export async function rescoreCardHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: HandlerDeps = {},
): Promise<{ card: PublicCard }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(RescoreCardInputSchema, rawInput ?? {}, 'Invalid rescore payload');
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());
  const tz = deps.householdTimezone ?? getConfig().householdTimezone;
  let readNow = getNow();
  const updated = await db.runTransaction(async (tx) => {
    const { cardRef, card: existing } = await loadVisibleCardInTransaction(
      tx,
      db,
      auth.ownerUserId,
      cardId,
    );

    if (input.ifUpdatedAt !== undefined && input.ifUpdatedAt !== existing.updatedAt) {
      throw new AppError(409, 'CONFLICT', 'Card was modified concurrently', {
        expectedUpdatedAt: input.ifUpdatedAt,
        actualUpdatedAt: existing.updatedAt,
      });
    }

    readNow = getNow();
    const nowIso = nextMonotonicIso(existing.updatedAt, readNow);
    const nextCard = CardSchema.parse({
      ...existing,
      priorityScore: null,
      priorityReason: null,
      priorityEscalation: 'auto',
      priorityEscalatedNotifiedAt: null,
      lastTouchedAt: nowIso,
      updatedAt: nowIso,
    });

    const diff = computeFieldDiff(existing, nextCard, [
      'priorityScore',
      'priorityReason',
      'priorityEscalation',
    ]);
    const activity = buildActivityEntry({
      cardId: nextCard.id,
      visibleToUserIds: nextCard.visibleToUserIds,
      auth,
      action: 'card.rescore_requested',
      diff,
      note: input.note ?? null,
      createdAt: nowIso,
    });

    tx.set(cardRef, nextCard);
    writeActivityInTransaction(tx, db, activity);
    writeEventInTransaction(tx, db, {
      type: 'card.rescore_requested',
      card: nextCard,
      auth,
      payload: { diff },
      note: input.note ?? null,
      timezone: tz,
      createdAt: nowIso,
    });

    return nextCard;
  });

  return {
    card: await presentPublicCard(db, auth.ownerUserId, updated, { now: readNow, timeZone: tz }),
  };
}
