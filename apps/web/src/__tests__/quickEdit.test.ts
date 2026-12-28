import { describe, expect, it } from 'vitest';
import type { Card } from '@agent-kanban/shared';
import {
  commandMatches,
  dueIsoDaysFromToday,
  dueUpdates,
  firmToggleUpdates,
  memberToggleUpdates,
  snoozeUpdates,
  tagDeltaUpdates,
} from '../lib/quickEdit.js';

function card(partial: Partial<Card> & Pick<Card, 'id'>): Card {
  return {
    title: partial.id,
    status: 'todo',
    archived: false,
    pinned: false,
    tags: [],
    assignedUserIds: [],
    awareUserIds: [],
    due: null,
    dueFirm: false,
    dueHasTime: false,
    deferUntil: null,
    ...partial,
  } as Card;
}

describe('quick edit payloads', () => {
  const now = new Date(2026, 0, 15, 15, 30, 0);

  it('encodes due dates as date-only UTC midnights from the local calendar', () => {
    expect(dueIsoDaysFromToday(now, 0)).toBe('2026-01-15T00:00:00.000Z');
    expect(dueIsoDaysFromToday(now, 1)).toBe('2026-01-16T00:00:00.000Z');
    expect(dueIsoDaysFromToday(now, 7)).toBe('2026-01-22T00:00:00.000Z');
    expect(dueUpdates([card({ id: 'a' })], null)).toEqual([
      { cardId: 'a', due: null, dueHasTime: false, dueFirm: false },
    ]);
  });

  it('adds and removes only the shared tag delta', () => {
    const cards = [card({ id: 'a', tags: ['home', 'errand'] }), card({ id: 'b', tags: ['home'] })];
    expect(tagDeltaUpdates(cards, ['home'], ['home', 'errand'])).toEqual([
      { cardId: 'a', addTags: ['errand'] },
      { cardId: 'b', addTags: ['errand'] },
    ]);
    expect(tagDeltaUpdates(cards, ['home', 'errand'], ['home'])).toEqual([
      { cardId: 'a', removeTags: ['errand'] },
      { cardId: 'b', removeTags: ['errand'] },
    ]);
    expect(tagDeltaUpdates(cards, ['home'], ['home'])).toEqual([]);
  });

  it('toggles a member off only when every card already has them', () => {
    const cards = [
      card({ id: 'a', assignedUserIds: [] }),
      card({ id: 'b', assignedUserIds: ['user-alex'] }),
    ];
    expect(memberToggleUpdates(cards, 'user-alex', 'assignedUserIds')).toEqual([
      { cardId: 'a', assignedUserIds: ['user-alex'] },
      { cardId: 'b', assignedUserIds: ['user-alex'] },
    ]);
    expect(
      memberToggleUpdates(
        [
          card({ id: 'a', awareUserIds: ['user-sam'] }),
          card({ id: 'b', awareUserIds: ['user-sam', 'user-alex'] }),
        ],
        'user-sam',
        'awareUserIds',
      ),
    ).toEqual([
      { cardId: 'a', awareUserIds: [] },
      { cardId: 'b', awareUserIds: ['user-alex'] },
    ]);
  });

  it('toggles firm for the whole selection and sets one snooze instant', () => {
    expect(
      firmToggleUpdates([card({ id: 'a', dueFirm: true }), card({ id: 'b', dueFirm: false })]),
    ).toEqual([
      { cardId: 'a', dueFirm: true },
      { cardId: 'b', dueFirm: true },
    ]);
    expect(firmToggleUpdates([card({ id: 'a', dueFirm: true })])).toEqual([
      { cardId: 'a', dueFirm: false },
    ]);
    expect(snoozeUpdates([card({ id: 'a' })], null)).toEqual([
      { cardId: 'a', nextActionAt: null, nextActionReason: null },
    ]);
    expect(snoozeUpdates([card({ id: 'a' })], '2026-01-16T14:00:00.000Z')).toEqual([
      {
        cardId: 'a',
        nextActionAt: '2026-01-16T14:00:00.000Z',
        nextActionReason: 'deferred',
      },
    ]);
  });

  it('matches command labels by substring or subsequence', () => {
    expect(commandMatches('Go to Schedule', 'Schedule')).toBe(true);
    expect(commandMatches('Go to Schedule', 'gts')).toBe(true);
    expect(commandMatches('Go to Schedule', '')).toBe(true);
    expect(commandMatches('Go to Schedule', 'zzz')).toBe(false);
  });
});
