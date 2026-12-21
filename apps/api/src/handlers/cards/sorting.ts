import {
  compareOrderedColumnCards,
  compareSnoozedCards,
  compareTodoCards,
  computeEffectivePriority,
  type Card,
  type CardStatus,
  type PublicCard,
} from '@agent-kanban/shared';
import { getConfig } from '../../config.js';

export { compareOrderedColumnCards, compareSnoozedCards, compareTodoCards };

/**
 * Keeps an explicit sortOrder. Status changes and archiving clear it when the
 * caller does not send a replacement position.
 */
export function resolveSortOrder(input: {
  existing: number | null;
  explicit: number | null | undefined;
  statusChanged: boolean;
  archived: boolean;
}): number | null {
  if (input.explicit !== undefined) {
    return input.explicit;
  }
  if (input.statusChanged || input.archived) {
    return null;
  }
  return input.existing;
}

export interface CardReadClock {
  now: Date;
  timeZone: string;
}

export function readClock(clock?: CardReadClock): CardReadClock {
  return {
    now: clock?.now ?? new Date(),
    timeZone: clock?.timeZone ?? getConfig().householdTimezone,
  };
}

function storedPriorityFloor(card: Card | PublicCard): number | null {
  if ('priorityBaseScore' in card) {
    return card.priorityBaseScore;
  }
  return card.priorityScore;
}

export function effectivePriorityForCard(card: Card | PublicCard, clock: CardReadClock) {
  return computeEffectivePriority({
    priorityScore: storedPriorityFloor(card),
    due: card.due,
    dueFirm: card.dueFirm,
    dueHasTime: card.dueHasTime,
    priorityEscalation: card.priorityEscalation,
    status: card.status,
    archived: card.archived,
    now: clock.now,
    timeZone: clock.timeZone,
  });
}

/**
 * To-Do order on the effective score. The stored card keeps the floor.
 * Pinned cards stay first. `sortOrder` stays out of this comparison.
 */
export function compareTodoCardsByEffectivePriority(
  now: Date,
  timeZone: string,
): (left: Card, right: Card) => number {
  const clock = { now, timeZone };
  const effectiveCache = new WeakMap<Card, Card>();
  const withEffectiveScore = (card: Card): Card => {
    const cached = effectiveCache.get(card);
    if (cached !== undefined) {
      return cached;
    }
    const next: Card = {
      ...card,
      priorityScore: effectivePriorityForCard(card, clock).priorityScore,
    };
    effectiveCache.set(card, next);
    return next;
  };
  return (left, right) => compareTodoCards(withEffectiveScore(left), withEffectiveScore(right));
}

export function listCardComparator(input: {
  statusFilter: readonly CardStatus[] | undefined;
  sort: 'priority' | 'updated' | undefined;
  allDeferred: boolean;
  now?: Date;
  timeZone?: string;
}): (left: Card, right: Card) => number {
  const byEffectivePriority = compareTodoCardsByEffectivePriority(
    input.now ?? new Date(),
    input.timeZone ?? getConfig().householdTimezone,
  );
  if (input.sort === 'priority') {
    return byEffectivePriority;
  }
  if (input.sort === 'updated') {
    return compareUpdatedDesc;
  }
  const onlyStatus = input.statusFilter?.length === 1 ? input.statusFilter[0] : undefined;
  if (onlyStatus !== undefined) {
    switch (onlyStatus) {
      case 'todo':
        return byEffectivePriority;
      case 'doing':
      case 'blocked':
        return compareOrderedColumnCards;
      case 'done':
        return compareUpdatedDesc;
      default: {
        const neverStatus: never = onlyStatus;
        return neverStatus;
      }
    }
  }
  if (input.allDeferred) {
    return compareSnoozedCards;
  }
  return compareUpdatedDesc;
}

export function compareUpdatedDesc(a: Card, b: Card): number {
  const updatedDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
  if (updatedDiff !== 0) {
    return updatedDiff;
  }
  const createdDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
  if (createdDiff !== 0) {
    return createdDiff;
  }
  return a.id.localeCompare(b.id);
}
