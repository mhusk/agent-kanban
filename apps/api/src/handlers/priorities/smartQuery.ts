import {
  SmartQueryInputSchema,
  isCardDeferred,
  isDueSoon,
  isOverdue,
  resolveEffectiveDueInstant,
  type PublicCard,
  type SmartQueryType,
} from '@agent-kanban/shared';
import { projectNextOccurrences } from '@agent-kanban/shared/server';
import { getConfig } from '../../config.js';
import { AppError, parseWithSchema } from '../../lib/errors.js';
import { getDb } from '../../lib/firebase.js';
import { visibleCardsQuery } from '../../lib/visibility.js';
import type { AuthContext } from '../../types/express.js';
import {
  compareTodoCardsByEffectivePriority,
  parseStoredCard,
  presentPublicCards,
  type CompleteCardHandlerDeps,
} from '../cards.js';

export async function smartQueryCardsHandler(
  auth: AuthContext,
  rawQuery: unknown,
  deps: CompleteCardHandlerDeps = {},
): Promise<{ query: SmartQueryType; days: number; timezone: string; cards: PublicCard[] }> {
  const input = parseWithSchema(
    SmartQueryInputSchema,
    rawQuery ?? {},
    'Invalid smart query parameters',
  );
  const db = deps.db ?? getDb();
  const tz = deps.householdTimezone ?? getConfig().householdTimezone;
  const now = (deps.now ?? (() => new Date()))();
  const clock = { now, timeZone: tz };

  const snap = await visibleCardsQuery(db, auth.ownerUserId).where('archived', '==', false).get();

  const visibleCards = snap.docs.map((doc) => parseStoredCard(doc.id, doc.data()));

  switch (input.query) {
    case 'overdue_or_due_within_days': {
      const days = input.days ?? 3;
      const matched = visibleCards.filter(
        (card) =>
          card.status !== 'done' && (isOverdue(card, now, tz) || isDueSoon(card, now, tz, days)),
      );
      const compareTodo = compareTodoCardsByEffectivePriority(now, tz);
      matched.sort((a, b) => {
        const aDueMs = resolveEffectiveDueInstant(a.due!, a.dueHasTime, tz).getTime();
        const bDueMs = resolveEffectiveDueInstant(b.due!, b.dueHasTime, tz).getTime();
        if (aDueMs !== bDueMs) {
          return aDueMs - bDueMs;
        }
        return compareTodo(a, b);
      });
      return {
        query: input.query,
        days,
        timezone: tz,
        cards: await presentPublicCards(db, auth.ownerUserId, matched, clock),
      };
    }
    case 'stale_in_todo_days': {
      const days = input.days ?? 14;
      const cutoffMs = now.getTime() - days * 24 * 60 * 60 * 1000;
      const stale = visibleCards.filter(
        (card) =>
          card.status === 'todo' &&
          !isCardDeferred(card, now) &&
          Date.parse(card.enteredStatusAt) <= cutoffMs,
      );
      stale.sort((a, b) => {
        const diff = Date.parse(a.enteredStatusAt) - Date.parse(b.enteredStatusAt);
        return diff !== 0 ? diff : a.id.localeCompare(b.id);
      });

      return {
        query: input.query,
        days,
        timezone: tz,
        cards: await presentPublicCards(db, auth.ownerUserId, stale, clock),
      };
    }
    case 'upcoming_recurring': {
      const days = input.days ?? 30;
      const horizonEndMs = now.getTime() + days * 24 * 60 * 60 * 1000;
      const matched = visibleCards.filter((card) => {
        if (card.recurrence === null) {
          return false;
        }
        if (card.due !== null && Date.parse(card.due) <= horizonEndMs) {
          return true;
        }
        try {
          const next = projectNextOccurrences(card.recurrence, now, card.due, 1, tz, {
            dueHasTime: card.dueHasTime,
          })[0];
          return next !== undefined && Date.parse(next) <= horizonEndMs;
        } catch (error) {
          throw new AppError(
            400,
            'INVALID_RECURRENCE',
            error instanceof Error ? error.message : 'Invalid card recurrence rule',
          );
        }
      });
      matched.sort((a, b) => {
        const aDue = a.due !== null ? Date.parse(a.due) : Number.POSITIVE_INFINITY;
        const bDue = b.due !== null ? Date.parse(b.due) : Number.POSITIVE_INFINITY;
        if (aDue !== bDue) {
          return aDue - bDue;
        }
        return a.id.localeCompare(b.id);
      });
      return {
        query: input.query,
        days,
        timezone: tz,
        cards: await presentPublicCards(db, auth.ownerUserId, matched, clock),
      };
    }
    default: {
      const unsupported: never = input.query;
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `Unsupported smart query "${String(unsupported)}"`,
      );
    }
  }
}
