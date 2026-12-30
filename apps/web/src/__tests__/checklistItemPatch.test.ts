import { CardSchema } from '@agent-kanban/shared';
import { describe, expect, it } from 'vitest';
import { reorderChecklistItemsInCard } from '../lib/checklistItemPatch.js';

describe('reorderChecklistItemsInCard', () => {
  const baseCard = CardSchema.parse({
    id: 'card-1',
    title: 'Monthly maintenance',
    description: '',
    status: 'todo',
    tags: [],
    assignedUserIds: ['user-alex'],
    awareUserIds: [],
    visibleToUserIds: ['user-alex'],
    priorityScore: null,
    priorityReason: null,
    due: null,
    dueFirm: false,
    dueHasTime: false,
    recurrence: null,
    checklists: [
      {
        id: 'chk-1',
        title: 'Appliances',
        items: [
          { id: 'item-1', text: 'Dishwasher', checked: false, declined: false, due: null },
          { id: 'item-2', text: 'Disposal', checked: false, declined: false, due: null },
          { id: 'item-3', text: 'Shower', checked: false, declined: false, due: null },
        ],
      },
    ],
    links: [],
    commentCount: 0,
    archived: false,
    enteredStatusAt: '2026-12-01T12:00:00.000Z',
    lastTouchedAt: '2026-12-01T12:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-12-01T12:00:00.000Z',
    updatedAt: '2026-12-01T12:00:00.000Z',
    searchTokens: [],
  });

  it('reorders matching checklist items and leaves invalid permutations untouched', () => {
    const reordered = reorderChecklistItemsInCard(baseCard, 'chk-1', [
      'item-2',
      'item-1',
      'item-3',
    ]);
    expect(reordered.checklists[0]?.items.map((item) => item.id)).toEqual([
      'item-2',
      'item-1',
      'item-3',
    ]);

    const wrongLength = reorderChecklistItemsInCard(baseCard, 'chk-1', ['item-2', 'item-1']);
    expect(wrongLength.checklists[0]?.items.map((item) => item.id)).toEqual([
      'item-1',
      'item-2',
      'item-3',
    ]);

    const duplicate = reorderChecklistItemsInCard(baseCard, 'chk-1', [
      'item-1',
      'item-1',
      'item-3',
    ]);
    expect(duplicate.checklists[0]?.items.map((item) => item.id)).toEqual([
      'item-1',
      'item-2',
      'item-3',
    ]);
  });
});
