import {
  CardSchema,
  CompleteCardInputSchema,
  EntityIdSchema,
  syncLegacyResurfaceFields,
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
import { loadVisibleCardInTransaction } from '../../lib/visibility.js';
import {
  buildActivityEntry,
  computeFieldDiff,
  writeActivityInTransaction,
} from '../../services/activity.js';
import { writeEventInTransaction } from '../../services/events.js';
import type { AuthContext } from '../../types/express.js';
import { nextMonotonicIso, type CompleteCardHandlerDeps } from './deps.js';
import { presentPublicCard } from './presenters.js';

export async function completeCardHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: CompleteCardHandlerDeps = {},
): Promise<{ card: PublicCard; recurringReset: boolean }> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(
    CompleteCardInputSchema,
    rawInput ?? {},
    'Invalid completion payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());
  const defaultTz = deps.householdTimezone ?? getConfig().householdTimezone;
  let readNow = getNow();

  const completed = await db.runTransaction(async (tx) => {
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

      const diff = computeFieldDiff(existing, nextCard, [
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
      const activity = buildActivityEntry({
        cardId: nextCard.id,
        visibleToUserIds: nextCard.visibleToUserIds,
        auth,
        action: 'card.completed',
        diff,
        note: input.note ?? null,
        createdAt: nowIso,
      });

      tx.set(cardRef, nextCard);
      writeActivityInTransaction(tx, db, activity);
      writeEventInTransaction(tx, db, {
        type: 'card.completed',
        card: nextCard,
        auth,
        payload: {
          recurringReset: false,
          previousDue: existing.due,
          nextDue: nextCard.due,
        },
        note: input.note ?? null,
        timezone: defaultTz,
        createdAt: nowIso,
      });

      return {
        card: nextCard,
        recurringReset: false,
      };
    }

    let resetChecklists: Checklist[];
    let nextDue: string;
    let nextDueHasTime: boolean;
    try {
      const reset = applyRecurringChecklistReset({
        checklists: existing.checklists,
        recurrence: existing.recurrence,
        completedAt: nowIso,
        currentDue: existing.due,
        dueHasTime: existing.dueHasTime,
        defaultTimezone: defaultTz,
      });
      resetChecklists = reset.checklists;
      nextDue = reset.due;
      nextDueHasTime = reset.dueHasTime;
    } catch (error) {
      throw new AppError(
        400,
        'INVALID_RECURRENCE',
        error instanceof Error ? error.message : 'Invalid card recurrence rule',
      );
    }

    let deferUntil: string | null;
    try {
      deferUntil = computeRecurrenceDeferUntil(existing.recurrence, nextDue, nowIso, defaultTz, {
        dueHasTime: nextDueHasTime,
      });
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

    const diff = computeFieldDiff(existing, nextCard, [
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
    ]);
    // Always record completed due -> next due on recurring completions even if unchanged.
    diff.due = {
      from: existing.due,
      to: nextDue,
    };

    const activity = buildActivityEntry({
      cardId: nextCard.id,
      visibleToUserIds: nextCard.visibleToUserIds,
      auth,
      action: 'card.completed',
      diff,
      note: input.note ?? null,
      createdAt: nowIso,
    });

    tx.set(cardRef, nextCard);
    writeActivityInTransaction(tx, db, activity);
    writeEventInTransaction(tx, db, {
      type: 'card.completed',
      card: nextCard,
      auth,
      payload: {
        recurringReset: true,
        previousDue: existing.due,
        nextDue,
      },
      note: input.note ?? null,
      timezone: defaultTz,
      createdAt: nowIso,
    });

    return {
      card: nextCard,
      recurringReset: true,
    };
  });

  return {
    card: await presentPublicCard(db, auth.ownerUserId, completed.card, {
      now: readNow,
      timeZone: defaultTz,
    }),
    recurringReset: completed.recurringReset,
  };
}
