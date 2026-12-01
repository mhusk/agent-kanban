import type { Card } from '../schemas/card.js';

export const SORT_ORDER_STEP = 1000;
export const SORT_ORDER_MIN_GAP = 1e-6;

export interface SortOrderUpdate {
  cardId: string;
  sortOrder: number;
}

export interface ReorderCardRef {
  id: string;
  sortOrder: number | null;
  pinned: boolean;
}

export type OrderedColumnId = 'todo' | 'doing' | 'blocked';

export interface ComputeReorderInput {
  /** Cards in comparator order. A To-Do list may include both pinned groups. */
  orderedCards: readonly ReorderCardRef[];
  /** Ids to insert, already in the contiguous block order they should keep. */
  movingIds: readonly string[];
  /**
   * Insertion index after `movingIds` are removed.
   * Within one pinned group this is an index into that group.
   * When `orderedCards` mixes To-Do pinned and unpinned cards, this is an index
   * into that full list and is clamped so the block stays in its own group.
   */
  targetIndex: number;
  column: OrderedColumnId;
  /** Pinned flag for moving ids that are not already in `orderedCards`. */
  incomingPinned?: boolean;
}

type SortableCard = Pick<
  Card,
  'id' | 'pinned' | 'sortOrder' | 'priorityScore' | 'due' | 'deferUntil' | 'createdAt' | 'updatedAt'
>;

function compareIso(left: string, right: string, direction: 'asc' | 'desc'): number {
  const diff = Date.parse(left) - Date.parse(right);
  if (diff === 0) {
    return 0;
  }
  return direction === 'asc' ? diff : -diff;
}

function compareNullableIsoAsc(left: string | null, right: string | null): number {
  if (left === null && right === null) {
    return 0;
  }
  if (left === null) {
    return 1;
  }
  if (right === null) {
    return -1;
  }
  return Date.parse(left) - Date.parse(right);
}

function compareNullableNumberDesc(left: number | null, right: number | null): number {
  if (left === null && right === null) {
    return 0;
  }
  if (left === null) {
    return 1;
  }
  if (right === null) {
    return -1;
  }
  return right - left;
}

/** Non-null sort orders come first, then ascending. Nulls tie. */
function compareSortOrderNonNullFirst(left: number | null, right: number | null): number {
  if (left === null && right === null) {
    return 0;
  }
  if (left === null) {
    return 1;
  }
  if (right === null) {
    return -1;
  }
  return left - right;
}

function compareId(left: string, right: string): number {
  return left.localeCompare(right);
}

/**
 * To-Do order: pinned DESC, sortOrder ASC (non-null first), priorityScore DESC
 * (nulls last), due ASC (nulls last), createdAt ASC, id ASC.
 */
export function compareTodoCards(left: SortableCard, right: SortableCard): number {
  if (left.pinned !== right.pinned) {
    return left.pinned ? -1 : 1;
  }
  const sortDiff = compareSortOrderNonNullFirst(left.sortOrder, right.sortOrder);
  if (sortDiff !== 0) {
    return sortDiff;
  }
  const scoreDiff = compareNullableNumberDesc(left.priorityScore, right.priorityScore);
  if (scoreDiff !== 0) {
    return scoreDiff;
  }
  const dueDiff = compareNullableIsoAsc(left.due, right.due);
  if (dueDiff !== 0) {
    return dueDiff;
  }
  const createdDiff = compareIso(left.createdAt, right.createdAt, 'asc');
  if (createdDiff !== 0) {
    return createdDiff;
  }
  return compareId(left.id, right.id);
}

/**
 * Doing / Blocked order: null sortOrder first (updatedAt DESC), then sortOrder ASC,
 * updatedAt DESC, createdAt DESC, id ASC.
 */
export function compareOrderedColumnCards(left: SortableCard, right: SortableCard): number {
  if (left.sortOrder === null || right.sortOrder === null) {
    if (left.sortOrder === null && right.sortOrder === null) {
      return compareRecent(left, right);
    }
    return left.sortOrder === null ? -1 : 1;
  }
  if (left.sortOrder !== right.sortOrder) {
    return left.sortOrder - right.sortOrder;
  }
  return compareRecent(left, right);
}

function compareRecent(left: SortableCard, right: SortableCard): number {
  const updatedDiff = compareIso(left.updatedAt, right.updatedAt, 'desc');
  if (updatedDiff !== 0) {
    return updatedDiff;
  }
  const createdDiff = compareIso(left.createdAt, right.createdAt, 'desc');
  if (createdDiff !== 0) {
    return createdDiff;
  }
  return compareId(left.id, right.id);
}

/** Snoozed order: deferUntil ASC (nulls last), updatedAt DESC, id ASC. */
export function compareSnoozedCards(left: SortableCard, right: SortableCard): number {
  const deferDiff = compareNullableIsoAsc(left.deferUntil, right.deferUntil);
  if (deferDiff !== 0) {
    return deferDiff;
  }
  const updatedDiff = compareIso(left.updatedAt, right.updatedAt, 'desc');
  if (updatedDiff !== 0) {
    return updatedDiff;
  }
  return compareId(left.id, right.id);
}

function dedupeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

function clampIndex(index: number, length: number): number {
  if (!Number.isFinite(index) || index < 0) {
    return 0;
  }
  if (index > length) {
    return length;
  }
  return Math.trunc(index);
}

function groupBounds(
  cards: readonly ReorderCardRef[],
  pinned: boolean,
): { start: number; end: number } {
  let start = -1;
  let end = -1;
  for (let index = 0; index < cards.length; index += 1) {
    if (cards[index]?.pinned === pinned) {
      if (start < 0) {
        start = index;
      }
      end = index + 1;
    }
  }
  if (start < 0) {
    const pinnedCount = cards.filter((card) => card.pinned).length;
    const at = pinned ? 0 : pinnedCount;
    return { start: at, end: at };
  }
  return { start, end };
}

function gapFits(span: number, count: number): boolean {
  return span / (count + 1) > SORT_ORDER_MIN_GAP;
}

function updatesFromAssignments(
  assigned: readonly SortOrderUpdate[],
  current: ReadonlyMap<string, number | null>,
): SortOrderUpdate[] {
  return assigned.filter((update) => current.get(update.cardId) !== update.sortOrder);
}

function assignmentsForInsertion(
  newOrder: readonly ReorderCardRef[],
  movingIds: readonly string[],
  prev: number | null | undefined,
  next: number | null | undefined,
): SortOrderUpdate[] {
  const count = movingIds.length;
  const rebalance =
    prev === null ||
    next === null ||
    (prev === undefined && next === undefined) ||
    (typeof next === 'number' && prev === undefined && !gapFits(next, count)) ||
    (typeof prev === 'number' && typeof next === 'number' && !gapFits(next - prev, count));

  if (rebalance) {
    return newOrder.map((card, index) => ({
      cardId: card.id,
      sortOrder: SORT_ORDER_STEP * (index + 1),
    }));
  }
  if (prev === undefined && typeof next === 'number') {
    const gap = next / (count + 1);
    return movingIds.map((cardId, index) => ({
      cardId,
      sortOrder: gap * (index + 1),
    }));
  }
  if (next === undefined && typeof prev === 'number') {
    return movingIds.map((cardId, index) => ({
      cardId,
      sortOrder: prev + SORT_ORDER_STEP * (index + 1),
    }));
  }
  if (typeof prev === 'number' && typeof next === 'number') {
    const gap = (next - prev) / (count + 1);
    return movingIds.map((cardId, index) => ({
      cardId,
      sortOrder: prev + gap * (index + 1),
    }));
  }
  return newOrder.map((card, index) => ({
    cardId: card.id,
    sortOrder: SORT_ORDER_STEP * (index + 1),
  }));
}

/**
 * Midpoint sortOrder updates for a contiguous block insertion.
 * Re-spaces the destination group with 1000, 2000, ... when a neighbor is
 * null or the gap between numbered neighbors is <= 1e-6.
 * In To-Do, cards stay in their pinned or unpinned group.
 */
export function computeReorderUpdates(input: ComputeReorderInput): SortOrderUpdate[] {
  switch (input.column) {
    case 'todo':
    case 'doing':
    case 'blocked':
      break;
    default: {
      const neverColumn: never = input.column;
      return neverColumn;
    }
  }

  const requestedIds = dedupeIds(input.movingIds);
  if (requestedIds.length === 0) {
    return [];
  }

  const byId = new Map(input.orderedCards.map((card) => [card.id, card]));
  const presentPinned = requestedIds
    .map((id) => byId.get(id)?.pinned)
    .find((pinned) => pinned !== undefined);
  const groupPinned =
    input.column === 'todo' ? (presentPinned ?? input.incomingPinned ?? false) : null;

  const movingIds = requestedIds.filter((id) => {
    if (groupPinned === null) {
      return true;
    }
    const card = byId.get(id);
    if (!card) {
      return (input.incomingPinned ?? false) === groupPinned;
    }
    return card.pinned === groupPinned;
  });
  if (movingIds.length === 0) {
    return [];
  }

  const movingSet = new Set(movingIds);
  const removed = input.orderedCards.filter((card) => !movingSet.has(card.id));
  const mixesPinnedGroups =
    groupPinned !== null && removed.some((card) => card.pinned !== groupPinned);

  let pool = removed;
  let index = clampIndex(input.targetIndex, removed.length);
  if (groupPinned !== null) {
    if (mixesPinnedGroups) {
      const bounds = groupBounds(removed, groupPinned);
      const clamped = clampIndex(index, removed.length);
      const bounded = Math.min(bounds.end, Math.max(bounds.start, clamped));
      pool = removed.filter((card) => card.pinned === groupPinned);
      index = bounded - bounds.start;
    } else {
      pool = removed.filter((card) => card.pinned === groupPinned);
      index = clampIndex(input.targetIndex, pool.length);
    }
  }

  const movingCards: ReorderCardRef[] = movingIds.map((id) => {
    const existing = byId.get(id);
    return (
      existing ?? {
        id,
        sortOrder: null,
        pinned: input.incomingPinned ?? false,
      }
    );
  });
  const newOrder = [...pool.slice(0, index), ...movingCards, ...pool.slice(index)];
  const prev = index === 0 ? undefined : pool[index - 1]?.sortOrder;
  const next = index >= pool.length ? undefined : pool[index]?.sortOrder;
  const current = new Map(input.orderedCards.map((card) => [card.id, card.sortOrder]));
  return updatesFromAssignments(assignmentsForInsertion(newOrder, movingIds, prev, next), current);
}
