import {
  isCardDeferred,
  type BulkCardUpdateItem,
  type Card,
  type CardStatus,
} from '@agent-kanban/shared';

export const KANBAN_COLUMN_IDS = ['todo', 'doing', 'blocked', 'done', 'snoozed'] as const;

export type KanbanColumnId = (typeof KANBAN_COLUMN_IDS)[number];

const STATUS_COLUMNS = ['todo', 'doing', 'blocked', 'done'] as const;

export type KanbanStatusColumnId = (typeof STATUS_COLUMNS)[number];

export interface KanbanColumnSlice {
  id: KanbanColumnId;
  cardIds: readonly string[];
}

export interface KanbanNavigation {
  columns: readonly KanbanColumnSlice[];
  moveCards: (direction: 'left' | 'right') => void;
}

const DRAG_BLOCK_SELECTOR = 'button, input, textarea, select, [role="checkbox"]';

export function parseKanbanColumnId(value: string | null): KanbanColumnId | null {
  switch (value) {
    case 'todo':
    case 'doing':
    case 'blocked':
    case 'done':
    case 'snoozed':
      return value;
    default:
      return null;
  }
}

export function isKanbanDragBlockedTarget(target: unknown): boolean {
  if (typeof target !== 'object' || target === null || !('closest' in target)) {
    return true;
  }
  const closest = (target as { closest: unknown }).closest;
  if (typeof closest !== 'function') {
    return true;
  }
  const match = (closest as (selector: string) => unknown).call(target, DRAG_BLOCK_SELECTOR);
  return match !== null && match !== undefined;
}

export function dragCardIds(input: { cardId: string; selectedIds: readonly string[] }): string[] {
  if (input.selectedIds.includes(input.cardId) && input.selectedIds.length > 1) {
    return [...input.selectedIds];
  }
  return [input.cardId];
}

export function adjacentStatusColumn(
  status: CardStatus,
  direction: 'left' | 'right',
): KanbanStatusColumnId | null {
  const index = STATUS_COLUMNS.indexOf(status);
  if (index < 0) {
    return null;
  }
  const next = index + (direction === 'right' ? 1 : -1);
  return STATUS_COLUMNS[next] ?? null;
}

export function columnDropUpdates(
  cards: readonly Pick<Card, 'id' | 'status' | 'deferUntil'>[],
  target: 'todo' | 'doing' | 'blocked',
  now: Date,
): BulkCardUpdateItem[] {
  return cards.flatMap((card) => {
    const deferred = isCardDeferred(card, now);
    if (card.status === target && !deferred) {
      return [];
    }
    return [
      {
        cardId: card.id,
        status: target,
        ...(deferred ? { deferUntil: null } : {}),
      },
    ];
  });
}

export function moveKanbanFocus(input: {
  columns: readonly KanbanColumnSlice[];
  focusedCardId: string | null;
  direction: 'left' | 'right' | 'up' | 'down';
}): string | null {
  const populated = input.columns.filter((column) => column.cardIds.length > 0);
  if (populated.length === 0) {
    return null;
  }

  const located = locateCard(input.columns, input.focusedCardId);
  if (input.direction === 'up' || input.direction === 'down') {
    const column = located ? input.columns[located.columnIndex] : populated[0];
    if (!column || column.cardIds.length === 0) {
      return null;
    }
    if (!located) {
      return input.direction === 'down'
        ? (column.cardIds[0] ?? null)
        : (column.cardIds[column.cardIds.length - 1] ?? null);
    }
    const nextIndex =
      input.direction === 'down'
        ? Math.min(column.cardIds.length - 1, located.cardIndex + 1)
        : Math.max(0, located.cardIndex - 1);
    return column.cardIds[nextIndex] ?? null;
  }

  if (!located) {
    const column = input.direction === 'right' ? populated[0] : populated[populated.length - 1];
    if (!column) {
      return null;
    }
    return input.direction === 'right'
      ? (column.cardIds[0] ?? null)
      : (column.cardIds[column.cardIds.length - 1] ?? null);
  }

  const step = input.direction === 'right' ? 1 : -1;
  let nextIndex = located.columnIndex + step;
  while (nextIndex >= 0 && nextIndex < input.columns.length) {
    const column = input.columns[nextIndex];
    if (column && column.cardIds.length > 0) {
      const cardIndex = Math.min(located.cardIndex, column.cardIds.length - 1);
      return column.cardIds[cardIndex] ?? input.focusedCardId;
    }
    nextIndex += step;
  }
  return input.focusedCardId;
}

function locateCard(
  columns: readonly KanbanColumnSlice[],
  cardId: string | null,
): { columnIndex: number; cardIndex: number } | null {
  if (cardId === null) {
    return null;
  }
  for (let columnIndex = 0; columnIndex < columns.length; columnIndex += 1) {
    const cardIndex = columns[columnIndex]?.cardIds.indexOf(cardId) ?? -1;
    if (cardIndex >= 0) {
      return { columnIndex, cardIndex };
    }
  }
  return null;
}
