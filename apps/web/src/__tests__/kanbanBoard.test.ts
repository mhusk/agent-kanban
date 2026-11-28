import { describe, expect, it } from 'vitest';
import {
  adjacentStatusColumn,
  columnDropUpdates,
  dragCardIds,
  isKanbanDragBlockedTarget,
  moveKanbanFocus,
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

  it('clears deferUntil when a snoozed card leaves for a status column', () => {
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
      { cardId: 'snoozed', status: 'doing', deferUntil: null },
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
