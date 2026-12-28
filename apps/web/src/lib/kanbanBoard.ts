import {
  computeReorderUpdates,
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
  reorderCard: (direction: 'up' | 'down') => void;
}

const DRAG_BLOCK_SELECTOR = 'button, input, textarea, select, [role="checkbox"]';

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
  cards: readonly (Pick<Card, 'id' | 'status' | 'deferUntil'> &
    Partial<Pick<Card, 'nextActionAt' | 'nextActionReason'>>)[],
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
        ...(deferred ? { nextActionAt: null, nextActionReason: null } : {}),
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

export const KANBAN_GROUP_IDS = [
  'todo-pinned',
  'todo-unpinned',
  'doing',
  'blocked',
  'done',
  'snoozed',
] as const;

export type KanbanGroupId = (typeof KANBAN_GROUP_IDS)[number];

export interface KanbanGroups {
  'todo-pinned': string[];
  'todo-unpinned': string[];
  doing: string[];
  blocked: string[];
  done: string[];
  snoozed: string[];
}

export interface KanbanDragProjection {
  groups: KanbanGroups;
  targetGroup: KanbanGroupId;
  targetIndex: number;
}

export interface BoardCardPatch {
  cardId: string;
  sortOrder?: number | null;
  status?: CardStatus;
  deferUntil?: string | null;
  nextActionAt?: string | null;
  nextActionReason?: Card['nextActionReason'];
  pinned?: boolean;
}

export function emptyKanbanGroups(): KanbanGroups {
  return {
    'todo-pinned': [],
    'todo-unpinned': [],
    doing: [],
    blocked: [],
    done: [],
    snoozed: [],
  };
}

export function isKanbanGroupId(value: string): value is KanbanGroupId {
  return (KANBAN_GROUP_IDS as readonly string[]).includes(value);
}

export function columnForGroup(group: KanbanGroupId): KanbanColumnId {
  switch (group) {
    case 'todo-pinned':
    case 'todo-unpinned':
      return 'todo';
    case 'doing':
    case 'blocked':
    case 'done':
    case 'snoozed':
      return group;
    default: {
      const neverGroup: never = group;
      return neverGroup;
    }
  }
}

export function buildKanbanGroups(input: {
  todo: readonly Pick<Card, 'id' | 'pinned'>[];
  doing: readonly Pick<Card, 'id'>[];
  blocked: readonly Pick<Card, 'id'>[];
  done: readonly Pick<Card, 'id'>[];
  snoozed: readonly Pick<Card, 'id'>[];
  visibleTodoIds: readonly string[];
}): KanbanGroups {
  const groups = emptyKanbanGroups();
  const visibleTodo = new Set(input.visibleTodoIds);
  for (const card of input.todo) {
    if (!visibleTodo.has(card.id)) {
      continue;
    }
    groups[card.pinned ? 'todo-pinned' : 'todo-unpinned'].push(card.id);
  }
  groups.doing = input.doing.map((card) => card.id);
  groups.blocked = input.blocked.map((card) => card.id);
  groups.done = input.done.map((card) => card.id);
  groups.snoozed = input.snoozed.map((card) => card.id);
  return groups;
}

export function findKanbanGroup(
  groups: KanbanGroups,
  cardId: string,
): { group: KanbanGroupId; index: number } | null {
  for (const group of KANBAN_GROUP_IDS) {
    const index = groups[group].indexOf(cardId);
    if (index >= 0) {
      return { group, index };
    }
  }
  return null;
}

function cloneGroups(groups: KanbanGroups): KanbanGroups {
  return {
    'todo-pinned': [...groups['todo-pinned']],
    'todo-unpinned': [...groups['todo-unpinned']],
    doing: [...groups.doing],
    blocked: [...groups.blocked],
    done: [...groups.done],
    snoozed: [...groups.snoozed],
  };
}

function isTodoGroup(group: KanbanGroupId): boolean {
  return group === 'todo-pinned' || group === 'todo-unpinned';
}

export function resolveDragMovingIds(input: {
  groups: KanbanGroups;
  dragIds: readonly string[];
  activeId: string;
  activeGroup: KanbanGroupId;
}): string[] {
  const selected = new Set(input.dragIds);
  selected.add(input.activeId);
  const visual = KANBAN_GROUP_IDS.flatMap((group) => input.groups[group]);
  const ordered = visual.filter((id) => selected.has(id));
  if (input.activeGroup === 'todo-pinned' || input.activeGroup === 'todo-unpinned') {
    const sameGroup = ordered.filter((id) => input.groups[input.activeGroup].includes(id));
    return sameGroup.length > 0 ? sameGroup : [input.activeId];
  }
  return ordered.length > 0 ? ordered : [input.activeId];
}

/**
 * Live hover order. `targetIndex` is the insertion index after the moving ids
 * are removed from the target group.
 */
export function projectKanbanDrag(input: {
  groups: KanbanGroups;
  movingIds: readonly string[];
  overId: string | null;
  overPlacement: 'before' | 'after';
  activeGroup: KanbanGroupId;
}): KanbanDragProjection {
  const movingIds = input.movingIds.length > 0 ? [...input.movingIds] : [];
  const movingSet = new Set(movingIds);
  const origin = findKanbanGroup(input.groups, movingIds[0] ?? '');
  const restoredIndex = (() => {
    if (!origin) {
      return 0;
    }
    const before = input.groups[origin.group]
      .slice(0, origin.index)
      .filter((id) => movingSet.has(id)).length;
    return origin.index - before;
  })();

  if (movingIds.length === 0 || input.overId === null || movingSet.has(input.overId)) {
    return {
      groups: cloneGroups(input.groups),
      targetGroup: origin?.group ?? input.activeGroup,
      targetIndex: restoredIndex,
    };
  }

  const groups = cloneGroups(input.groups);
  for (const group of KANBAN_GROUP_IDS) {
    groups[group] = groups[group].filter((id) => !movingSet.has(id));
  }

  let targetGroup: KanbanGroupId = input.activeGroup;
  let targetIndex = restoredIndex;
  if (isKanbanGroupId(input.overId)) {
    targetGroup = input.overId;
    targetIndex = input.overPlacement === 'before' ? 0 : groups[targetGroup].length;
  } else {
    const over = findKanbanGroup(groups, input.overId);
    if (over) {
      targetGroup = over.group;
      targetIndex = over.index + (input.overPlacement === 'after' ? 1 : 0);
    }
  }

  if (isTodoGroup(targetGroup)) {
    if (isTodoGroup(input.activeGroup)) {
      return {
        groups: cloneGroups(input.groups),
        targetGroup: input.activeGroup,
        targetIndex: restoredIndex,
      };
    }
    return { groups, targetGroup, targetIndex: 0 };
  }

  const bounded = Math.min(groups[targetGroup].length, Math.max(0, targetIndex));
  groups[targetGroup] = [
    ...groups[targetGroup].slice(0, bounded),
    ...movingIds,
    ...groups[targetGroup].slice(bounded),
  ];
  return { groups, targetGroup, targetIndex: bounded };
}

export function keyboardReorderTarget(input: {
  orderedIds: readonly string[];
  cardId: string;
  direction: 'up' | 'down';
}): { targetIndex: number } | null {
  const index = input.orderedIds.indexOf(input.cardId);
  if (index < 0) {
    return null;
  }
  switch (input.direction) {
    case 'up':
      if (index === 0) {
        return null;
      }
      return { targetIndex: index - 1 };
    case 'down':
      if (index >= input.orderedIds.length - 1) {
        return null;
      }
      return { targetIndex: index + 1 };
    default: {
      const neverDirection: never = input.direction;
      return neverDirection;
    }
  }
}

export function buildPositionalDropUpdates(input: {
  destination: readonly (Pick<Card, 'id' | 'sortOrder' | 'pinned' | 'status' | 'deferUntil'> &
    Partial<Pick<Card, 'nextActionAt' | 'nextActionReason'>>)[];
  moving: readonly (Pick<Card, 'id' | 'sortOrder' | 'pinned' | 'status' | 'deferUntil'> &
    Partial<Pick<Card, 'nextActionAt' | 'nextActionReason'>>)[];
  targetIndex: number;
  target: 'todo' | 'doing' | 'blocked';
  now: Date;
}): BulkCardUpdateItem[] {
  if (input.moving.length === 0) {
    return [];
  }
  if (input.target === 'todo') {
    const items: BulkCardUpdateItem[] = [];
    for (const moving of input.moving) {
      const deferred = isCardDeferred(moving, input.now);
      if (moving.status === 'todo' && !deferred) {
        continue;
      }
      items.push({
        cardId: moving.id,
        status: 'todo',
        sortOrder: null,
        ...(deferred ? { nextActionAt: null, nextActionReason: null } : {}),
      });
    }
    return items;
  }
  const sortUpdates = computeReorderUpdates({
    orderedCards: input.destination.map((card) => ({
      id: card.id,
      sortOrder: card.sortOrder,
      pinned: card.pinned,
    })),
    movingIds: input.moving.map((card) => card.id),
    targetIndex: input.targetIndex,
    column: input.target,
    incomingPinned: input.moving[0]?.pinned ?? false,
  });
  const sortById = new Map(sortUpdates.map((update) => [update.cardId, update.sortOrder]));
  const movingById = new Map(input.moving.map((card) => [card.id, card]));
  const items: BulkCardUpdateItem[] = [];
  for (const update of sortUpdates) {
    const moving = movingById.get(update.cardId);
    if (!moving) {
      items.push({ cardId: update.cardId, sortOrder: update.sortOrder });
      continue;
    }
    const deferred = isCardDeferred(moving, input.now);
    items.push({
      cardId: moving.id,
      sortOrder: update.sortOrder,
      ...(moving.status !== input.target ? { status: input.target } : {}),
      ...(deferred ? { nextActionAt: null, nextActionReason: null } : {}),
    });
  }
  for (const moving of input.moving) {
    if (sortById.has(moving.id)) {
      continue;
    }
    const deferred = isCardDeferred(moving, input.now);
    if (moving.status === input.target && !deferred) {
      continue;
    }
    items.push({
      cardId: moving.id,
      ...(moving.status !== input.target ? { status: input.target } : {}),
      ...(deferred ? { nextActionAt: null, nextActionReason: null } : {}),
    });
  }
  return items;
}

export function applyBoardCardPatches<T extends { id: string }>(
  cards: readonly T[],
  patches: readonly BoardCardPatch[],
): T[] {
  if (patches.length === 0) {
    return [...cards];
  }
  const byId = new Map(patches.map((patch) => [patch.cardId, patch]));
  return cards.map((card) => {
    const patch = byId.get(card.id);
    if (!patch) {
      return card;
    }
    const clearDeferred = patch.nextActionAt === null && patch.nextActionReason === null;
    return {
      ...card,
      ...(patch.sortOrder !== undefined ? { sortOrder: patch.sortOrder } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.deferUntil !== undefined ? { deferUntil: patch.deferUntil } : {}),
      ...(patch.nextActionAt !== undefined ? { nextActionAt: patch.nextActionAt } : {}),
      ...(patch.nextActionReason !== undefined ? { nextActionReason: patch.nextActionReason } : {}),
      ...(clearDeferred ? { deferUntil: null } : {}),
      ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
    };
  });
}
