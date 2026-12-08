import { describe, expect, it } from 'vitest';
import {
  SORT_ORDER_MIN_GAP,
  SORT_ORDER_STEP,
  compareOrderedColumnCards,
  compareSnoozedCards,
  compareTodoCards,
  computeReorderUpdates,
  type ReorderCardRef,
} from '../utils/cardOrder.js';

interface OrderFixture extends ReorderCardRef {
  priorityScore: number | null;
  due: string | null;
  deferUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

function card(id: string, overrides: Partial<OrderFixture> = {}): OrderFixture {
  return {
    id,
    sortOrder: null,
    pinned: false,
    priorityScore: null,
    due: null,
    deferUntil: null,
    createdAt: '2026-05-01T12:00:00.000Z',
    updatedAt: '2026-05-01T12:00:00.000Z',
    ...overrides,
  };
}

function ids(cards: readonly { id: string }[]): string[] {
  return cards.map((entry) => entry.id);
}

function applyUpdates(
  cards: readonly OrderFixture[],
  updates: readonly { cardId: string; sortOrder: number }[],
): OrderFixture[] {
  const next = new Map(updates.map((update) => [update.cardId, update.sortOrder]));
  return cards.map((entry) =>
    next.has(entry.id) ? { ...entry, sortOrder: next.get(entry.id)! } : entry,
  );
}

describe('compareTodoCards', () => {
  it('orders pinned, then priority, due, createdAt, and id, ignoring sortOrder', () => {
    const cards = [
      card('unpinned-null-high', { priorityScore: 90, createdAt: '2026-05-03T00:00:00.000Z' }),
      card('unpinned-second', { sortOrder: 2000, priorityScore: 1 }),
      card('pinned-null', { pinned: true, priorityScore: 5 }),
      card('pinned-manual', { pinned: true, sortOrder: 1000, priorityScore: 1 }),
      card('unpinned-first', { sortOrder: 1000, priorityScore: 1 }),
      card('scored-99', { sortOrder: null, priorityScore: 99 }),
      card('same-score-later', {
        priorityScore: 40,
        due: '2026-05-02T00:00:00.000Z',
        createdAt: '2026-05-04T00:00:00.000Z',
      }),
      card('same-score-sooner', {
        priorityScore: 40,
        due: '2026-05-01T00:00:00.000Z',
        createdAt: '2026-05-05T00:00:00.000Z',
      }),
      card('same-due-later-id', {
        priorityScore: 20,
        due: '2026-05-08T00:00:00.000Z',
        createdAt: '2026-05-02T00:00:00.000Z',
      }),
      card('same-due-earlier-id', {
        priorityScore: 20,
        due: '2026-05-08T00:00:00.000Z',
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
      card('id-z', {
        priorityScore: 10,
        due: '2026-05-09T00:00:00.000Z',
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
      card('id-a', {
        priorityScore: 10,
        due: '2026-05-09T00:00:00.000Z',
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
    ];
    expect(ids([...cards].sort(compareTodoCards))).toEqual([
      'pinned-null',
      'pinned-manual',
      'scored-99',
      'unpinned-null-high',
      'same-score-sooner',
      'same-score-later',
      'same-due-earlier-id',
      'same-due-later-id',
      'id-a',
      'id-z',
      'unpinned-first',
      'unpinned-second',
    ]);
  });
});

describe('compareOrderedColumnCards', () => {
  it('keeps null sortOrder cards first by newest updatedAt, then ascending sortOrder', () => {
    const cards = [
      card('placed-2000', {
        sortOrder: 2000,
        updatedAt: '2026-05-08T00:00:00.000Z',
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
      card('null-older', {
        updatedAt: '2026-05-02T00:00:00.000Z',
        createdAt: '2026-05-02T00:00:00.000Z',
      }),
      card('null-newer', {
        updatedAt: '2026-05-04T00:00:00.000Z',
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
      card('placed-1000', {
        sortOrder: 1000,
        updatedAt: '2026-05-01T00:00:00.000Z',
        createdAt: '2026-05-03T00:00:00.000Z',
      }),
      card('placed-1000-older', {
        sortOrder: 1000,
        updatedAt: '2026-05-01T00:00:00.000Z',
        createdAt: '2026-05-01T00:00:00.000Z',
      }),
    ];
    expect(ids([...cards].sort(compareOrderedColumnCards))).toEqual([
      'null-newer',
      'null-older',
      'placed-1000',
      'placed-1000-older',
      'placed-2000',
    ]);
  });
});

describe('compareSnoozedCards', () => {
  it('orders by wake time, then newest update, then id', () => {
    const cards = [
      card('later', {
        deferUntil: '2026-06-02T00:00:00.000Z',
        updatedAt: '2026-05-02T00:00:00.000Z',
      }),
      card('sooner-old', {
        deferUntil: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-05-01T00:00:00.000Z',
      }),
      card('sooner-new', {
        deferUntil: '2026-06-01T00:00:00.000Z',
        updatedAt: '2026-05-03T00:00:00.000Z',
      }),
      card('missing-wake', { deferUntil: null, id: 'missing-wake' }),
    ];
    expect(ids([...cards].sort(compareSnoozedCards))).toEqual([
      'sooner-new',
      'sooner-old',
      'later',
      'missing-wake',
    ]);
  });
});

describe('computeReorderUpdates', () => {
  it('uses the midpoint for one card and evenly spaced points for a block', () => {
    const cards = [
      card('a', { sortOrder: 1000 }),
      card('b', { sortOrder: 2000 }),
      card('c', { sortOrder: 3000 }),
      card('d', { sortOrder: 5000 }),
    ];
    expect(
      computeReorderUpdates({
        orderedCards: cards,
        movingIds: ['c'],
        targetIndex: 1,
        column: 'doing',
      }),
    ).toEqual([{ cardId: 'c', sortOrder: 1500 }]);

    expect(
      computeReorderUpdates({
        orderedCards: cards,
        movingIds: ['b', 'c'],
        targetIndex: 1,
        column: 'blocked',
      }),
    ).toEqual([
      { cardId: 'b', sortOrder: 1000 + (5000 - 1000) / 3 },
      { cardId: 'c', sortOrder: 1000 + (2 * (5000 - 1000)) / 3 },
    ]);
  });

  it('places a card at the start and end without re-spacing numbered neighbors', () => {
    const cards = [
      card('a', { sortOrder: 1000 }),
      card('b', { sortOrder: 2000 }),
      card('c', { sortOrder: 3000 }),
    ];
    expect(
      computeReorderUpdates({
        orderedCards: cards,
        movingIds: ['c'],
        targetIndex: 0,
        column: 'doing',
      }),
    ).toEqual([{ cardId: 'c', sortOrder: 500 }]);
    expect(
      computeReorderUpdates({
        orderedCards: cards,
        movingIds: ['a'],
        targetIndex: 2,
        column: 'doing',
      }),
    ).toEqual([{ cardId: 'a', sortOrder: 3000 + SORT_ORDER_STEP }]);
  });

  it('re-spaces the group when a neighbor is null so the block lands in the hovered slot', () => {
    const cards = [card('null-a'), card('null-b'), card('placed', { sortOrder: 1000 })];
    const updates = computeReorderUpdates({
      orderedCards: cards,
      movingIds: ['placed'],
      targetIndex: 1,
      column: 'doing',
    });
    const resorted = [...applyUpdates(cards, updates)].sort(compareOrderedColumnCards);
    expect(ids(resorted)).toEqual(['null-a', 'placed', 'null-b']);
    expect(updates.map((update) => update.sortOrder)).toEqual([
      SORT_ORDER_STEP,
      SORT_ORDER_STEP * 2,
      SORT_ORDER_STEP * 3,
    ]);
  });

  it('re-spaces when the numbered gap drops to the minimum', () => {
    const cards = [
      card('a', { sortOrder: 1 }),
      card('b', { sortOrder: 1 + SORT_ORDER_MIN_GAP }),
      card('c', { sortOrder: 5 }),
    ];
    const updates = computeReorderUpdates({
      orderedCards: cards,
      movingIds: ['c'],
      targetIndex: 1,
      column: 'doing',
    });
    expect(updates).toEqual([
      { cardId: 'a', sortOrder: SORT_ORDER_STEP },
      { cardId: 'c', sortOrder: SORT_ORDER_STEP * 2 },
      { cardId: 'b', sortOrder: SORT_ORDER_STEP * 3 },
    ]);
  });

  it('seeds an empty column and incoming cards with 1000 steps', () => {
    expect(
      computeReorderUpdates({
        orderedCards: [],
        movingIds: ['incoming-a', 'incoming-b'],
        targetIndex: 0,
        column: 'blocked',
      }),
    ).toEqual([
      { cardId: 'incoming-a', sortOrder: SORT_ORDER_STEP },
      { cardId: 'incoming-b', sortOrder: SORT_ORDER_STEP * 2 },
    ]);
  });

  it('keeps To-Do sortOrder writes inside the pinned group, and priority wins when re-sorted', () => {
    const cards = [
      card('pin-a', { pinned: true, sortOrder: 1000, priorityScore: 80 }),
      card('pin-b', { pinned: true, sortOrder: 2000, priorityScore: 10 }),
      card('free-a', { sortOrder: 1000, priorityScore: 90 }),
      card('free-b', { sortOrder: 2000, priorityScore: 1 }),
    ];
    const clamped = computeReorderUpdates({
      orderedCards: cards,
      movingIds: ['free-b', 'pin-b'],
      targetIndex: 0,
      column: 'todo',
    });
    const resorted = [...applyUpdates(cards, clamped)].sort(compareTodoCards);
    expect(ids(resorted)).toEqual(['pin-a', 'pin-b', 'free-a', 'free-b']);
    expect(clamped).toEqual([{ cardId: 'free-b', sortOrder: 500 }]);

    const withinPinned = computeReorderUpdates({
      orderedCards: cards,
      movingIds: ['pin-a'],
      targetIndex: 99,
      column: 'todo',
    });
    expect(withinPinned).toEqual([{ cardId: 'pin-a', sortOrder: 2000 + SORT_ORDER_STEP }]);
    expect(ids([...applyUpdates(cards, withinPinned)].sort(compareTodoCards)).slice(0, 2)).toEqual([
      'pin-a',
      'pin-b',
    ]);
  });

  it('drops an incoming unpinned block into the unpinned To-Do group', () => {
    const cards = [
      card('pin-a', { pinned: true, sortOrder: 1000 }),
      card('free-a', { sortOrder: 1000 }),
    ];
    const updates = computeReorderUpdates({
      orderedCards: cards,
      movingIds: ['incoming'],
      targetIndex: 0,
      column: 'todo',
      incomingPinned: false,
    });
    expect(updates).toEqual([{ cardId: 'incoming', sortOrder: 500 }]);
  });
});
