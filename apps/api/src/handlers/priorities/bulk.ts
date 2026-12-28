import {
  BulkCardUpdateSchema,
  BulkPriorityUpdateSchema,
  CardSchema,
  normalizeTag,
  normalizeTags,
  resolveCardWaitingOnWrite,
  resolvePriorityFloorWrite,
  type Card,
  type PublicCard,
} from '@agent-kanban/shared';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import {
  buildActivityEntry,
  computeFieldDiff,
  writeActivityInTransaction,
} from '../../services/activity.js';
import { writeBulkEventsInTransaction, writeEventInTransaction } from '../../services/events.js';
import { runIdempotentTransaction } from '../../services/idempotency.js';
import { visibleEntityIds } from '../../services/noteLinks.js';
import type { AuthContext } from '../../types/express.js';
import {
  assertCardVisible,
  dedupeStrings,
  nextMonotonicIso,
  parseStoredCard,
  resolveDueWrite,
  resolveResurfaceWriteOrThrow,
  resolveSortOrder,
  toPublicCard,
  type CreateCardHandlerOptions,
} from '../cards.js';
import {
  BULK_TRACKED_DIFF_FIELDS,
  RECURRING_BULK_DONE_MESSAGE,
  applyMembershipDelta,
  assertUniqueCardIds,
  latestIso,
} from './shared.js';

export async function bulkUpdatePrioritiesHandler(
  auth: AuthContext,
  rawInput: unknown,
  options: CreateCardHandlerOptions = {},
): Promise<{ status: number; body: { cards: PublicCard[] }; replayed: boolean }> {
  const input = parseWithSchema(
    BulkPriorityUpdateSchema,
    rawInput,
    'Invalid bulk priority update payload',
  );
  assertUniqueCardIds(input.updates.map((u) => u.cardId));

  const db = options.db ?? getDb();
  const now = (options.now ?? (() => new Date()))();
  const timeZone = options.householdTimezone ?? getConfig().householdTimezone;

  return runIdempotentTransaction(db, {
    scope: 'cards.bulk_priorities',
    ownerUserId: auth.ownerUserId,
    idempotencyKey: options.idempotencyKey,
    now,
    execute: async (tx) => {
      const cardRefs = input.updates.map((item) => db.collection('cards').doc(item.cardId));
      const snaps = await Promise.all(cardRefs.map((ref) => tx.get(ref)));

      const existingCards = snaps.map((snap) =>
        assertCardVisible(
          snap.exists ? parseStoredCard(snap.id, snap.data() ?? {}) : null,
          auth.ownerUserId,
        ),
      );

      const visibleNoteIds = await visibleEntityIds(
        db,
        auth.ownerUserId,
        'notes',
        existingCards.flatMap((card) => card.linkedNoteIds),
      );

      const updatedCards: Card[] = [];

      for (let i = 0; i < input.updates.length; i += 1) {
        const update = input.updates[i]!;
        const existing = existingCards[i]!;
        const cardRef = cardRefs[i]!;
        const nowIso = nextMonotonicIso(existing.updatedAt, now);
        const priorityWrite = resolvePriorityFloorWrite({
          storedFloor: existing.priorityScore,
          storedMode: existing.priorityEscalation,
          storedNotifiedAt: existing.priorityEscalatedNotifiedAt,
          sentPriorityScore: update.priorityScore,
          ...(update.priorityBaseScore !== undefined
            ? { sentPriorityBaseScore: update.priorityBaseScore }
            : {}),
          ...(update.priorityEscalation !== undefined
            ? { sentPriorityEscalation: update.priorityEscalation }
            : {}),
          due: existing.due,
          dueFirm: existing.dueFirm,
          dueHasTime: existing.dueHasTime,
          status: existing.status,
          archived: existing.archived,
          now,
          timeZone,
          dueChanged: false,
        });

        const nextCard = CardSchema.parse({
          ...existing,
          priorityScore: priorityWrite.priorityScore,
          priorityReason:
            update.priorityReason !== undefined ? update.priorityReason : existing.priorityReason,
          priorityEscalation: priorityWrite.priorityEscalation,
          priorityEscalatedNotifiedAt: priorityWrite.priorityEscalatedNotifiedAt,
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
          action: 'card.prioritized',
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
          payload: { diff },
          note: input.note ?? null,
          createdAt: nowIso,
        });
        updatedCards.push(nextCard);
      }

      return {
        status: 200,
        body: {
          cards: updatedCards.map((card) => toPublicCard(card, visibleNoteIds, { now, timeZone })),
        },
      };
    },
  });
}

export async function bulkUpdateCardsHandler(
  auth: AuthContext,
  rawInput: unknown,
  options: CreateCardHandlerOptions = {},
): Promise<{ status: number; body: { cards: PublicCard[] }; replayed: boolean }> {
  const input = parseWithSchema(BulkCardUpdateSchema, rawInput, 'Invalid bulk card update payload');
  assertUniqueCardIds(input.updates.map((u) => u.cardId));

  const db = options.db ?? getDb();
  const now = (options.now ?? (() => new Date()))();
  const timeZone = options.householdTimezone ?? getConfig().householdTimezone;

  return runIdempotentTransaction(db, {
    scope: 'cards.bulk_update',
    ownerUserId: auth.ownerUserId,
    idempotencyKey: options.idempotencyKey,
    now,
    execute: async (tx) => {
      const cardRefs = input.updates.map((item) => db.collection('cards').doc(item.cardId));
      const snaps = await Promise.all(cardRefs.map((ref) => tx.get(ref)));

      const existingCards = snaps.map((snap) =>
        assertCardVisible(
          snap.exists ? parseStoredCard(snap.id, snap.data() ?? {}) : null,
          auth.ownerUserId,
        ),
      );

      const visibleNoteIds = await visibleEntityIds(
        db,
        auth.ownerUserId,
        'notes',
        existingCards.flatMap((card) => card.linkedNoteIds),
      );

      const plans: Array<{
        nextCard: Card;
        nowIso: string;
        rescoreRequested: boolean;
      }> = [];

      for (let i = 0; i < input.updates.length; i += 1) {
        const update = input.updates[i]!;
        const existing = existingCards[i]!;
        const nowIso = nextMonotonicIso(existing.updatedAt, now);

        if (update.status === 'done' && existing.recurrence !== null) {
          throw new AppError(400, 'VALIDATION_ERROR', RECURRING_BULK_DONE_MESSAGE);
        }

        const status = update.status ?? existing.status;
        const touchesTags =
          update.tags !== undefined ||
          update.addTags !== undefined ||
          update.removeTags !== undefined;
        let tags = update.tags !== undefined ? [...update.tags] : [...existing.tags];
        if (update.addTags !== undefined && update.addTags.length > 0) {
          tags = [...tags, ...update.addTags];
        }
        if (update.removeTags !== undefined && update.removeTags.length > 0) {
          const removeSet = new Set(update.removeTags.map((tag) => normalizeTag(tag)));
          tags = tags.filter((tag) => !removeSet.has(normalizeTag(tag)));
        }
        if (touchesTags) {
          tags = normalizeTags(tags);
        }

        const assignedUserIds = applyMembershipDelta(
          existing.assignedUserIds,
          update.assignedUserIds,
          update.addAssignedUserIds,
          update.removeAssignedUserIds,
        );
        const awareUserIds = applyMembershipDelta(
          existing.awareUserIds,
          update.awareUserIds,
          update.addAwareUserIds,
          update.removeAwareUserIds,
        );
        const visibleToUserIds = dedupeStrings([...assignedUserIds, ...awareUserIds]);
        if (visibleToUserIds.length === 0) {
          throw new AppError(
            400,
            'VALIDATION_ERROR',
            'At least one assigned or aware user is required for card visibility',
          );
        }

        const normalizedDue = resolveDueWrite({
          due: update.due,
          dueInDays: update.dueInDays,
          dueHasTime: update.dueHasTime,
          existingDue: existing.due,
          existingDueHasTime: existing.dueHasTime,
          now,
          timeZone,
        });
        const dueChanged =
          normalizedDue.due !== existing.due || normalizedDue.dueHasTime !== existing.dueHasTime;
        const due = normalizedDue.due;
        const rescoreRequested = update.rescoreRequested === true;
        const archived = update.archived !== undefined ? update.archived : existing.archived;
        const waitingOn = resolveCardWaitingOnWrite({
          input: update.waitingOn,
          existing: existing.waitingOn,
          status,
          archived,
          nowIso,
        });
        const resurface = resolveResurfaceWriteOrThrow({
          status,
          previousStatus: existing.status,
          archived,
          waitingOn,
          waitingOnExplicitlyCleared: update.waitingOn !== undefined && waitingOn === null,
          existing: {
            nextActionAt: existing.nextActionAt,
            nextActionReason: existing.nextActionReason,
            checkBackNotifiedAt: existing.checkBackNotifiedAt,
          },
          nextActionAt: update.nextActionAt,
          nextActionInDays: update.nextActionInDays,
          nextActionReason: update.nextActionReason,
          deferUntil: update.deferUntil,
          followUpAt: update.followUpAt,
          now,
          timeZone,
        });

        const nextCard = CardSchema.parse({
          ...existing,
          status,
          tags,
          assignedUserIds,
          awareUserIds,
          visibleToUserIds,
          due,
          dueFirm: update.dueFirm !== undefined ? update.dueFirm : existing.dueFirm,
          dueHasTime: normalizedDue.dueHasTime,
          archived,
          pinned: update.pinned !== undefined ? update.pinned : existing.pinned,
          sortOrder: resolveSortOrder({
            existing: existing.sortOrder,
            explicit: update.sortOrder,
            statusChanged: update.status !== undefined && update.status !== existing.status,
            archived: update.archived === true,
          }),
          nextActionAt: resurface.nextActionAt,
          nextActionReason: resurface.nextActionReason,
          deferUntil: resurface.deferUntil,
          followUpAt: resurface.followUpAt,
          checkBackAt: resurface.checkBackAt,
          actionableFrom: resurface.actionableFrom,
          checkBackNotifiedAt: resurface.checkBackChanged ? null : existing.checkBackNotifiedAt,
          waitingOn,
          priorityScore: rescoreRequested ? null : existing.priorityScore,
          priorityReason: rescoreRequested ? null : existing.priorityReason,
          priorityEscalation: rescoreRequested ? 'auto' : existing.priorityEscalation,
          priorityEscalatedNotifiedAt:
            rescoreRequested || dueChanged ? null : existing.priorityEscalatedNotifiedAt,
          enteredStatusAt:
            update.enteredStatusAt !== undefined
              ? update.enteredStatusAt
              : status !== existing.status
                ? nowIso
                : existing.enteredStatusAt,
          lastTouchedAt: nowIso,
          updatedAt: nowIso,
          dueSoonNotifiedAt: dueChanged ? null : existing.dueSoonNotifiedAt,
          overdueNotifiedAt: dueChanged ? null : existing.overdueNotifiedAt,
        });

        plans.push({ nextCard, nowIso, rescoreRequested });
      }

      const updatedCards: Card[] = [];
      for (let i = 0; i < plans.length; i += 1) {
        const plan = plans[i]!;
        const existing = existingCards[i]!;
        const cardRef = cardRefs[i]!;
        const diff = computeFieldDiff(existing, plan.nextCard, BULK_TRACKED_DIFF_FIELDS);
        const activity = buildActivityEntry({
          cardId: plan.nextCard.id,
          visibleToUserIds: plan.nextCard.visibleToUserIds,
          auth,
          action: 'card.updated',
          diff,
          note: input.note ?? null,
          createdAt: plan.nowIso,
        });

        tx.set(cardRef, plan.nextCard);
        writeActivityInTransaction(tx, db, activity);
        updatedCards.push(plan.nextCard);
      }

      writeBulkEventsInTransaction(tx, db, {
        cards: updatedCards,
        auth,
        actionSummary: 'updated',
        rescoreRequestedCardIds: plans
          .filter((plan) => plan.rescoreRequested)
          .map((plan) => plan.nextCard.id),
        note: input.note ?? null,
        createdAt: latestIso(plans.map((plan) => plan.nowIso)),
      });

      return {
        status: 200,
        body: {
          cards: updatedCards.map((card) => toPublicCard(card, visibleNoteIds, { now, timeZone })),
        },
      };
    },
  });
}
