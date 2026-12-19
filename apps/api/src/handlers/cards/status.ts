import {
  ArchiveCardInputSchema,
  CardSchema,
  ChangeCardStatusInputSchema,
  EntityIdSchema,
  RescoreCardInputSchema,
  type PublicCard,
} from '@agent-kanban/shared';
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
import { nextMonotonicIso, resolveFollowUpAt, type HandlerDeps } from './deps.js';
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

    const nowIso = nextMonotonicIso(existing.updatedAt, getNow());
    const statusChanged = input.status !== existing.status;
    const followUpAt = resolveFollowUpAt({
      status: input.status,
      archived: existing.archived,
      followUpAt: undefined,
      existingFollowUpAt: existing.followUpAt,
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
      followUpAt,
      enteredStatusAt: statusChanged ? nowIso : existing.enteredStatusAt,
      lastTouchedAt: nowIso,
      updatedAt: nowIso,
    });

    const diff = computeFieldDiff(existing, nextCard, ['status', 'sortOrder', 'followUpAt']);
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
      createdAt: nowIso,
    });

    return nextCard;
  });

  return { card: await presentPublicCard(db, auth.ownerUserId, updated) };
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

    const nowIso = nextMonotonicIso(existing.updatedAt, getNow());
    const archiving = input.archived === true;
    const followUpAt = resolveFollowUpAt({
      status: existing.status,
      archived: input.archived,
      followUpAt: undefined,
      existingFollowUpAt: existing.followUpAt,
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
      deferUntil: archiving ? null : existing.deferUntil,
      followUpAt,
      lastTouchedAt: nowIso,
      updatedAt: nowIso,
    });

    const diff = computeFieldDiff(existing, nextCard, [
      'archived',
      'pinned',
      'sortOrder',
      'deferUntil',
      'followUpAt',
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
      createdAt: nowIso,
    });

    return nextCard;
  });

  return { card: await presentPublicCard(db, auth.ownerUserId, updated) };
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

    const nowIso = nextMonotonicIso(existing.updatedAt, getNow());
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
      createdAt: nowIso,
    });

    return nextCard;
  });

  return { card: await presentPublicCard(db, auth.ownerUserId, updated) };
}
