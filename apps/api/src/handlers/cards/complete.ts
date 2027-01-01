import { CompleteCardInputSchema, EntityIdSchema, type PublicCard } from '@agent-kanban/shared';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import { loadVisibleCardInTransaction } from '../../lib/visibility.js';
import { buildActivityEntry, writeActivityInTransaction } from '../../services/activity.js';
import { writeEventInTransaction } from '../../services/events.js';
import {
  runIdempotentTransaction,
  type IdempotentTransactionResult,
} from '../../services/idempotency.js';
import { visibleEntityIds } from '../../services/noteLinks.js';
import type { AuthContext } from '../../types/express.js';
import { computeCompletionDiff, planCardCompletion } from './completionPlan.js';
import type { CompleteCardHandlerDeps } from './deps.js';
import { toPublicCard } from './presenters.js';

export async function completeCardHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: CompleteCardHandlerDeps = {},
): Promise<IdempotentTransactionResult<{ card: PublicCard; recurringReset: boolean }>> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(
    CompleteCardInputSchema,
    rawInput ?? {},
    'Invalid completion payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());
  const defaultTz = deps.householdTimezone ?? getConfig().householdTimezone;
  const initialNow = getNow();

  return runIdempotentTransaction<{ card: PublicCard; recurringReset: boolean }>(db, {
    scope: 'cards.complete',
    resourceKey: cardId,
    ownerUserId: auth.ownerUserId,
    idempotencyKey: deps.idempotencyKey,
    now: initialNow,
    execute: async (tx) => {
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

      const visibleNoteIds = await visibleEntityIds(
        db,
        auth.ownerUserId,
        'notes',
        existing.linkedNoteIds,
      );

      const readNow = getNow();
      const plan = planCardCompletion(existing, readNow, defaultTz);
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
      writeEventInTransaction(tx, db, {
        type: 'card.completed',
        card: plan.nextCard,
        auth,
        payload: {
          recurringReset: plan.recurringReset,
          previousDue: plan.existing.due,
          nextDue: plan.nextCard.due,
        },
        note: input.note ?? null,
        timezone: defaultTz,
        createdAt: plan.nowIso,
      });

      return {
        status: 200,
        body: {
          card: toPublicCard(plan.nextCard, visibleNoteIds, {
            now: readNow,
            timeZone: defaultTz,
          }),
          recurringReset: plan.recurringReset,
        },
      };
    },
  });
}
