import {
  BulkCompleteCardsSchema,
  CardSchema,
  syncLegacyResurfaceFields,
  type Card,
  type Checklist,
  type PublicCard,
} from '@agent-kanban/shared';
import {
  applyRecurringChecklistReset,
  computeRecurrenceDeferUntil,
} from '@agent-kanban/shared/server';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import {
  buildActivityEntry,
  computeFieldDiff,
  writeActivityInTransaction,
} from '../../services/activity.js';
import { writeBulkEventsInTransaction } from '../../services/events.js';
import { runIdempotentTransaction } from '../../services/idempotency.js';
import { visibleEntityIds } from '../../services/noteLinks.js';
import type { AuthContext } from '../../types/express.js';
import {
  assertCardVisible,
  nextMonotonicIso,
  parseStoredCard,
  toPublicCard,
  type CreateCardHandlerOptions,
} from '../cards.js';
import { assertUniqueCardIds, latestIso } from './shared.js';

interface PlannedCompletion {
  existing: Card;
  nextCard: Card;
  recurringReset: boolean;
  nowIso: string;
}

function planBulkCompletion(
  existing: Card,
  now: Date,
  householdTimezone: string,
): PlannedCompletion {
  const nowIso = nextMonotonicIso(existing.updatedAt, now);

  if (existing.recurrence === null) {
    const legacy = syncLegacyResurfaceFields(null, null);
    const nextCard = CardSchema.parse({
      ...existing,
      status: 'done',
      pinned: false,
      sortOrder: null,
      nextActionAt: null,
      nextActionReason: null,
      ...legacy,
      waitingOn: null,
      checkBackNotifiedAt: null,
      lastCompletedAt: nowIso,
      enteredStatusAt: existing.status !== 'done' ? nowIso : existing.enteredStatusAt,
      lastTouchedAt: nowIso,
      updatedAt: nowIso,
    });
    return { existing, nextCard, recurringReset: false, nowIso };
  }

  let nextDue: string;
  let nextDueHasTime: boolean;
  let resetChecklists: Checklist[];
  try {
    const reset = applyRecurringChecklistReset({
      checklists: existing.checklists,
      recurrence: existing.recurrence,
      completedAt: nowIso,
      currentDue: existing.due,
      dueHasTime: existing.dueHasTime,
      defaultTimezone: householdTimezone,
    });
    nextDue = reset.due;
    nextDueHasTime = reset.dueHasTime;
    resetChecklists = reset.checklists;
  } catch (error) {
    throw new AppError(
      400,
      'INVALID_RECURRENCE',
      error instanceof Error ? error.message : 'Invalid card recurrence rule',
    );
  }

  let deferUntil: string | null;
  try {
    deferUntil = computeRecurrenceDeferUntil(
      existing.recurrence,
      nextDue,
      nowIso,
      householdTimezone,
      { dueHasTime: nextDueHasTime },
    );
  } catch (error) {
    throw new AppError(
      400,
      'INVALID_RECURRENCE',
      error instanceof Error ? error.message : 'Invalid card recurrence rule',
    );
  }

  const nextActionReason = deferUntil !== null ? ('deferred' as const) : null;
  const legacy = syncLegacyResurfaceFields(deferUntil, nextActionReason);
  const nextCard = CardSchema.parse({
    ...existing,
    status: 'todo',
    due: nextDue,
    dueHasTime: nextDueHasTime,
    checklists: resetChecklists,
    priorityScore: null,
    priorityReason: null,
    priorityEscalation: 'auto',
    priorityEscalatedNotifiedAt: null,
    pinned: false,
    sortOrder: null,
    nextActionAt: deferUntil,
    nextActionReason,
    ...legacy,
    waitingOn: null,
    checkBackNotifiedAt: null,
    lastCompletedAt: nowIso,
    dueSoonNotifiedAt: null,
    overdueNotifiedAt: null,
    enteredStatusAt: nowIso,
    lastTouchedAt: nowIso,
    updatedAt: nowIso,
  });

  return { existing, nextCard, recurringReset: true, nowIso };
}

export async function bulkCompleteCardsHandler(
  auth: AuthContext,
  rawInput: unknown,
  options: CreateCardHandlerOptions & { householdTimezone?: string } = {},
): Promise<{
  status: number;
  body: { cards: PublicCard[]; completedCardIds: string[]; recurringResetCardIds: string[] };
  replayed: boolean;
}> {
  const input = parseWithSchema(BulkCompleteCardsSchema, rawInput, 'Invalid bulk complete payload');
  assertUniqueCardIds(input.cardIds);

  const db = options.db ?? getDb();
  const now = (options.now ?? (() => new Date()))();
  const householdTimezone = options.householdTimezone ?? getConfig().householdTimezone;

  return runIdempotentTransaction(db, {
    scope: 'cards.bulk_complete',
    ownerUserId: auth.ownerUserId,
    idempotencyKey: options.idempotencyKey,
    now,
    execute: async (tx) => {
      const cardRefs = input.cardIds.map((cardId) => db.collection('cards').doc(cardId));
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

      const plans = existingCards.map((existing) =>
        planBulkCompletion(existing, now, householdTimezone),
      );
      const updatedCards: Card[] = [];
      const completedCardIds: string[] = [];
      const recurringResetCardIds: string[] = [];

      for (let i = 0; i < plans.length; i += 1) {
        const plan = plans[i]!;
        const cardRef = cardRefs[i]!;
        const diff = plan.recurringReset
          ? computeFieldDiff(plan.existing, plan.nextCard, [
              'status',
              'due',
              'priorityScore',
              'priorityReason',
              'priorityEscalation',
              'checklists',
              'pinned',
              'sortOrder',
              'nextActionAt',
              'nextActionReason',
              'deferUntil',
              'followUpAt',
              'checkBackAt',
              'actionableFrom',
              'waitingOn',
              'lastCompletedAt',
            ])
          : computeFieldDiff(plan.existing, plan.nextCard, [
              'status',
              'pinned',
              'sortOrder',
              'nextActionAt',
              'nextActionReason',
              'deferUntil',
              'followUpAt',
              'checkBackAt',
              'actionableFrom',
              'waitingOn',
              'lastCompletedAt',
            ]);
        if (plan.recurringReset) {
          diff.due = {
            from: plan.existing.due,
            to: plan.nextCard.due,
          };
        }

        const activity = buildActivityEntry({
          cardId: plan.nextCard.id,
          visibleToUserIds: plan.nextCard.visibleToUserIds,
          auth,
          action: 'card.completed',
          diff,
          note: input.note ?? null,
          createdAt: plan.nowIso,
        });

        tx.set(cardRef, plan.nextCard);
        writeActivityInTransaction(tx, db, activity);
        updatedCards.push(plan.nextCard);
        if (plan.recurringReset) {
          recurringResetCardIds.push(plan.nextCard.id);
        } else {
          completedCardIds.push(plan.nextCard.id);
        }
      }

      writeBulkEventsInTransaction(tx, db, {
        cards: updatedCards,
        auth,
        actionSummary: 'completed',
        completedCardIds,
        recurringResetCardIds,
        note: input.note ?? null,
        createdAt: latestIso(plans.map((plan) => plan.nowIso)),
      });

      return {
        status: 200,
        body: {
          cards: updatedCards.map((card) =>
            toPublicCard(card, visibleNoteIds, { now, timeZone: householdTimezone }),
          ),
          completedCardIds,
          recurringResetCardIds,
        },
      };
    },
  });
}
