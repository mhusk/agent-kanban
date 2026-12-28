import { describe, expect, it } from 'vitest';
import {
  adjacentStatusColumn,
  applyBoardCardPatches,
  buildKanbanGroups,
  buildPositionalDropUpdates,
  columnDropUpdates,
  dragCardIds,
  emptyKanbanGroups,
  keyboardReorderTarget,
  isKanbanDragBlockedTarget,
  moveKanbanFocus,
  projectKanbanDrag,
  resolveDragMovingIds,
  type KanbanColumnSlice,
} from '../lib/kanbanBoard.js';

const columns: readonly KanbanColumnSlice[] = [
  { id: 'todo', cardIds: ['todo-a', 'todo-b'] },
  { id: 'doing', cardIds: ['doing-a', 'doing-b'] },
  { id: 'blocked', cardIds: [] },
  { id: 'done', cardIds: ['done-a'] },
];

describe('moveKanbanFocus', () => {
  it('stays inside the active column for vertical movement', () => {
    expect(moveKanbanFocus({ columns, focusedCardId: 'todo-a', direction: 'down' })).toBe('todo-b');
    expect(moveKanbanFocus({ columns, focusedCardId: 'todo-b', direction: 'down' })).toBe('todo-b');
    expect(moveKanbanFocus({ columns, focusedCardId: 'doing-b', direction: 'up' })).toBe('doing-a');
    expect(moveKanbanFocus({ columns, focusedCardId: null, direction: 'down' })).toBe('todo-a');
    expect(moveKanbanFocus({ columns, focusedCardId: null, direction: 'up' })).toBe('todo-b');
  });

  it('moves across visible columns and skips an empty one', () => {
    expect(moveKanbanFocus({ columns, focusedCardId: 'todo-b', direction: 'right' })).toBe(
      'doing-b',
    );
    expect(moveKanbanFocus({ columns, focusedCardId: 'doing-a', direction: 'right' })).toBe(
      'done-a',
    );
    expect(moveKanbanFocus({ columns, focusedCardId: 'done-a', direction: 'left' })).toBe(
      'doing-a',
    );
    expect(moveKanbanFocus({ columns, focusedCardId: 'todo-a', direction: 'left' })).toBe('todo-a');
    expect(moveKanbanFocus({ columns, focusedCardId: null, direction: 'right' })).toBe('todo-a');
  });
});

describe('column moves', () => {
  const now = new Date('2026-11-28T17:00:00.000Z');

  it('drags the whole selection only when the dragged card is selected', () => {
    expect(dragCardIds({ cardId: 'a', selectedIds: ['a', 'b'] })).toEqual(['a', 'b']);
    expect(dragCardIds({ cardId: 'c', selectedIds: ['a', 'b'] })).toEqual(['c']);
    expect(dragCardIds({ cardId: 'a', selectedIds: ['a'] })).toEqual(['a']);
  });

  it('steps through status columns and stops at the ends', () => {
    expect(adjacentStatusColumn('todo', 'left')).toBeNull();
    expect(adjacentStatusColumn('todo', 'right')).toBe('doing');
    expect(adjacentStatusColumn('blocked', 'right')).toBe('done');
    expect(adjacentStatusColumn('done', 'right')).toBeNull();
    expect(adjacentStatusColumn('done', 'left')).toBe('blocked');
  });

  it('clears nextActionAt/nextActionReason when a snoozed card leaves for a status column', () => {
    expect(
      columnDropUpdates(
        [
          { id: 'plain', status: 'todo', deferUntil: null },
          { id: 'snoozed', status: 'todo', deferUntil: '2026-12-01T15:00:00.000Z' },
          { id: 'already', status: 'doing', deferUntil: null },
        ],
        'doing',
        now,
      ),
    ).toEqual([
      { cardId: 'plain', status: 'doing' },
      { cardId: 'snoozed', status: 'doing', nextActionAt: null, nextActionReason: null },
    ]);
  });

  it('ignores drags that start on controls', () => {
    const button = { closest: (selector: string) => (selector.includes('button') ? button : null) };
    const card = { closest: () => null };
    expect(isKanbanDragBlockedTarget(button)).toBe(true);
    expect(isKanbanDragBlockedTarget(card)).toBe(false);
    expect(isKanbanDragBlockedTarget(null)).toBe(true);
  });
});

function placed(
  id: string,
  sortOrder: number | null,
  extras: {
    pinned?: boolean;
    status?: 'todo' | 'doing' | 'blocked';
    deferUntil?: string | null;
  } = {},
) {
  return {
    id,
    sortOrder,
    pinned: extras.pinned ?? false,
    status: extras.status ?? 'doing',
    deferUntil: extras.deferUntil ?? null,
  };
}

describe('kanban drag projection', () => {
  const groups = {
    ...emptyKanbanGroups(),
    'todo-pinned': ['pin-a', 'pin-b'],
    'todo-unpinned': ['free-a', 'free-b', 'free-c'],
    doing: ['doing-a', 'doing-b', 'doing-c'],
  };

  it('opens a slot below the hovered card when the pointer is in its lower half', () => {
    const projected = projectKanbanDrag({
      groups,
      movingIds: ['doing-a'],
      overId: 'doing-b',
      overPlacement: 'after',
      activeGroup: 'doing',
    });
    expect(projected.groups.doing).toEqual(['doing-b', 'doing-a', 'doing-c']);
    expect(projected.targetGroup).toBe('doing');
    expect(projected.targetIndex).toBe(1);
  });

  it('keeps pin-a before pin-b when a drag stays inside To-Do', () => {
    const projected = projectKanbanDrag({
      groups,
      movingIds: ['pin-a'],
      overId: 'pin-b',
      overPlacement: 'after',
      activeGroup: 'todo-pinned',
    });
    expect(projected.groups['todo-pinned']).toEqual(['pin-a', 'pin-b']);
    expect(projected.groups['todo-unpinned']).toEqual(['free-a', 'free-b', 'free-c']);
    expect(projected.targetGroup).toBe('todo-pinned');
  });

  it('removes a Doing card from Doing when it hovers To-Do and does not insert it there', () => {
    const projected = projectKanbanDrag({
      groups,
      movingIds: ['doing-a'],
      overId: 'free-b',
      overPlacement: 'before',
      activeGroup: 'doing',
    });
    expect(projected.groups.doing).toEqual(['doing-b', 'doing-c']);
    expect(projected.groups['todo-pinned']).toEqual(['pin-a', 'pin-b']);
    expect(projected.groups['todo-unpinned']).toEqual(['free-a', 'free-b', 'free-c']);
    expect(projected.targetGroup).toBe('todo-unpinned');
  });

  it('moves a multi-select block in visual order and leaves the other To-Do group behind', () => {
    const moving = resolveDragMovingIds({
      groups,
      dragIds: ['free-c', 'pin-b', 'free-a'],
      activeId: 'free-a',
      activeGroup: 'todo-unpinned',
    });
    expect(moving).toEqual(['free-a', 'free-c']);
    const projected = projectKanbanDrag({
      groups,
      movingIds: moving,
      overId: 'doing-b',
      overPlacement: 'before',
      activeGroup: 'todo-unpinned',
    });
    expect(projected.groups.doing).toEqual(['doing-a', 'free-a', 'free-c', 'doing-b', 'doing-c']);
    expect(projected.groups['todo-unpinned']).toEqual(['free-b']);
    expect(projected.groups['todo-pinned']).toEqual(['pin-a', 'pin-b']);
  });
});

describe('positional drop updates', () => {
  const now = new Date('2026-11-28T17:00:00.000Z');

  it('writes a midpoint in place and a status plus sortOrder when changing columns', () => {
    expect(
      buildPositionalDropUpdates({
        destination: [placed('a', 1000), placed('b', 2000), placed('c', 3000)],
        moving: [placed('c', 3000)],
        targetIndex: 0,
        target: 'doing',
        now,
      }),
    ).toEqual([{ cardId: 'c', sortOrder: 500 }]);

    expect(
      buildPositionalDropUpdates({
        destination: [placed('a', 1000, { status: 'blocked' })],
        moving: [placed('mover', null, { status: 'doing' })],
        targetIndex: 0,
        target: 'blocked',
        now,
      }),
    ).toEqual([{ cardId: 'mover', sortOrder: 500, status: 'blocked' }]);

    expect(
      buildPositionalDropUpdates({
        destination: [placed('a', 1000, { status: 'todo' })],
        moving: [
          placed('snoozed', null, { status: 'todo', deferUntil: '2026-12-01T15:00:00.000Z' }),
        ],
        targetIndex: 0,
        target: 'todo',
        now,
      }),
    ).toEqual([
      {
        cardId: 'snoozed',
        status: 'todo',
        sortOrder: null,
        nextActionAt: null,
        nextActionReason: null,
      },
    ]);
  });

  it('clears sortOrder when a Doing card enters To-Do and writes nothing for a card already there', () => {
    expect(
      buildPositionalDropUpdates({
        destination: [placed('free-a', null, { status: 'todo' })],
        moving: [placed('doing-a', 1500, { status: 'doing' })],
        targetIndex: 0,
        target: 'todo',
        now,
      }),
    ).toEqual([{ cardId: 'doing-a', status: 'todo', sortOrder: null }]);

    expect(
      buildPositionalDropUpdates({
        destination: [placed('free-a', 1000, { status: 'todo' })],
        moving: [placed('free-a', 1000, { status: 'todo' })],
        targetIndex: 1,
        target: 'todo',
        now,
      }),
    ).toEqual([]);
  });

  it('patches the board cache and steps keyboard order until the group edge', () => {
    expect(
      applyBoardCardPatches(
        [
          { id: 'a', sortOrder: 1000, status: 'doing' },
          { id: 'b', sortOrder: null, status: 'doing' },
        ],
        [{ cardId: 'b', sortOrder: 500, status: 'todo' }],
      ),
    ).toEqual([
      { id: 'a', sortOrder: 1000, status: 'doing' },
      { id: 'b', sortOrder: 500, status: 'todo' },
    ]);
    expect(
      keyboardReorderTarget({ orderedIds: ['a', 'b', 'c'], cardId: 'b', direction: 'up' }),
    ).toEqual({ targetIndex: 0 });
    expect(
      keyboardReorderTarget({ orderedIds: ['a', 'b', 'c'], cardId: 'b', direction: 'down' }),
    ).toEqual({ targetIndex: 2 });
    expect(
      keyboardReorderTarget({ orderedIds: ['a', 'b'], cardId: 'a', direction: 'up' }),
    ).toBeNull();
    expect(
      keyboardReorderTarget({ orderedIds: ['a', 'b'], cardId: 'b', direction: 'down' }),
    ).toBeNull();
  });

  it('builds groups from the cards that are actually rendered', () => {
    const groups = buildKanbanGroups({
      todo: [
        placed('pin', 1000, { pinned: true, status: 'todo' }),
        placed('shown', null, { status: 'todo' }),
        placed('hidden', null, { status: 'todo' }),
      ],
      doing: [],
      blocked: [],
      done: [],
      snoozed: [],
      visibleTodoIds: ['pin', 'shown'],
    });
    expect(groups['todo-pinned']).toEqual(['pin']);
    expect(groups['todo-unpinned']).toEqual(['shown']);
  });
});
