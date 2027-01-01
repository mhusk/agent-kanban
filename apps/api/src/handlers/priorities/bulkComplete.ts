import { BulkCompleteCardsSchema, type Card, type PublicCard } from '@agent-kanban/shared';
import { getConfig } from '../../config.js';
import { parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import { buildActivityEntry, writeActivityInTransaction } from '../../services/activity.js';
import { writeBulkEventsInTransaction } from '../../services/events.js';
import { runIdempotentTransaction } from '../../services/idempotency.js';
import { visibleEntityIds } from '../../services/noteLinks.js';
import type { AuthContext } from '../../types/express.js';
import {
  assertCardVisible,
  computeCompletionDiff,
  parseStoredCard,
  planCardCompletion,
  toPublicCard,
  type CreateCardHandlerOptions,
} from '../cards.js';
import { assertUniqueCardIds, latestIso } from './shared.js';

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
        planCardCompletion(existing, now, householdTimezone),
      );
      const updatedCards: Card[] = [];
      const completedCardIds: string[] = [];
      const recurringResetCardIds: string[] = [];

      for (let i = 0; i < plans.length; i += 1) {
        const plan = plans[i]!;
        const cardRef = cardRefs[i]!;
        const diff = computeCompletionDiff(plan);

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
