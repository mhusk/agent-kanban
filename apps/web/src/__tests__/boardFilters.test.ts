import type { User } from '@agent-kanban/shared';
import { describe, expect, it } from 'vitest';
import {
  boardFiltersAreActive,
  cardMatchesBoardFilters,
  computeBoardFilterCounts,
  filterBoardOptions,
  parseBoardFiltersFromSearch,
  resolvePersonFilterUser,
  resolveQuickAddFilterDefaults,
  serializeBoardFiltersToSearchParams,
  type BoardFilterCard,
} from '../lib/boardFilters.js';

const alex: User = {
  id: 'user-alex',
  workosUserId: null,
  email: 'alex@example.test',
  displayName: 'Alex Rivera',
  handle: 'alex',
  role: 'admin',
  createdAt: '2026-01-01T12:00:00.000Z',
};

const sam: User = {
  id: 'user-sam',
  workosUserId: null,
  email: 'sam@example.test',
  displayName: 'Sam Rivera',
  handle: 'sam',
  role: 'member',
  createdAt: '2026-01-01T12:05:00.000Z',
};

const users = [alex, sam];

function card(tags: string[], assignedUserIds: string[]): BoardFilterCard {
  return { tags, assignedUserIds };
}

describe('parseBoardFiltersFromSearch', () => {
  it('parses comma and repeated tag params, and normalizes person', () => {
    const comma = parseBoardFiltersFromSearch(new URLSearchParams('tag=Home,errands&person=@Sam'));
    expect(comma).toEqual({ person: 'sam', tags: ['errands', 'home'] });
    const repeated = parseBoardFiltersFromSearch(
      new URLSearchParams('tag=errands&tag=home,errands&person=user-sam'),
    );
    expect(repeated).toEqual({ person: 'user-sam', tags: ['errands', 'home'] });
    expect(parseBoardFiltersFromSearch(new URLSearchParams('tag=&person='))).toEqual({
      person: 'all',
      tags: [],
    });
  });
});

describe('resolvePersonFilterUser', () => {
  it('resolves me, handles, user ids, cold load, and unknown handles', () => {
    expect(resolvePersonFilterUser('me', [], alex.id)).toEqual({ status: 'me', userId: alex.id });
    expect(resolvePersonFilterUser('@sam', users, alex.id)).toMatchObject({
      status: 'member',
      userId: sam.id,
      handle: 'sam',
    });
    expect(resolvePersonFilterUser('user-sam', users, alex.id).status).toBe('member');
    expect(resolvePersonFilterUser('sam', [], alex.id)).toEqual({
      status: 'loading',
      token: 'sam',
    });
    expect(resolvePersonFilterUser('nobody', users, alex.id)).toEqual({
      status: 'unknown',
      token: 'nobody',
    });
  });
});

describe('serializeBoardFiltersToSearchParams', () => {
  it('writes me and a canonical handle, sorts tags, and keeps unrelated params', () => {
    const current = new URLSearchParams('view=board&person=keep&tag=old');
    const me = serializeBoardFiltersToSearchParams(
      current,
      { person: 'me', tags: ['home', 'Errands', 'home'] },
      users,
    );
    expect(me.get('view')).toBe('board');
    expect(me.get('person')).toBe('me');
    expect(me.get('tag')).toBe('errands,home');
    const samParams = serializeBoardFiltersToSearchParams(
      current,
      { person: sam.id, tags: [] },
      users,
    );
    expect(samParams.get('person')).toBe('sam');
    expect(samParams.has('tag')).toBe(false);
    const cold = serializeBoardFiltersToSearchParams(
      new URLSearchParams('person=sam'),
      { person: 'sam', tags: [] },
      [],
    );
    expect(cold.get('person')).toBe('sam');
    const cleared = serializeBoardFiltersToSearchParams(
      current,
      { person: 'all', tags: [] },
      users,
    );
    expect(cleared.has('person')).toBe(false);
    expect(cleared.has('tag')).toBe(false);
  });
});

describe('cardMatchesBoardFilters', () => {
  const homeErrand = card(['Home', 'errands'], [sam.id]);
  const groceries = card(['groceries'], [alex.id]);

  it('requires every selected tag and the resolved person', () => {
    expect(
      cardMatchesBoardFilters(
        homeErrand,
        { person: 'sam', tags: ['home', 'errands'] },
        users,
        alex.id,
      ),
    ).toBe(true);
    expect(
      cardMatchesBoardFilters(
        homeErrand,
        { person: 'sam', tags: ['home', 'groceries'] },
        users,
        alex.id,
      ),
    ).toBe(false);
    expect(cardMatchesBoardFilters(groceries, { person: 'me', tags: [] }, users, alex.id)).toBe(
      true,
    );
    expect(
      cardMatchesBoardFilters(homeErrand, { person: 'nobody', tags: [] }, users, alex.id),
    ).toBe(false);
    expect(cardMatchesBoardFilters(homeErrand, { person: 'sam', tags: [] }, [], alex.id)).toBe(
      false,
    );
  });
});

describe('computeBoardFilterCounts', () => {
  const visible = [
    card(['home', 'errands'], [sam.id]),
    card(['home'], [alex.id]),
    card(['groceries'], [alex.id]),
    card(['home', 'errands'], [alex.id, sam.id]),
  ];

  it('counts person options under the active tags and tag options as if added', () => {
    const counts = computeBoardFilterCounts(
      visible,
      { person: 'all', tags: ['home'] },
      users,
      alex.id,
      ['home', 'errands', 'groceries'],
    );
    expect(counts.people.all).toBe(3);
    expect(counts.people.me).toBe(2);
    expect(counts.people[sam.id]).toBe(2);
    expect(counts.tags.home).toBe(3);
    expect(counts.tags.errands).toBe(2);
    expect(counts.tags.groceries).toBe(0);
  });
});

describe('filterBoardOptions', () => {
  it('keeps a selected tag that is not on the loaded cards and narrows by query', () => {
    const options = filterBoardOptions('err', users, ['home'], ['errands'], alex.id);
    expect(options.tags).toEqual(['errands']);
    expect(options.people.map((option) => option.token)).toEqual([]);
  });
});

describe('resolveQuickAddFilterDefaults', () => {
  it('assigns the filtered person and keeps the creator aware', () => {
    const defaults = resolveQuickAddFilterDefaults(
      { person: 'sam', tags: ['errands', 'home'] },
      users,
      alex.id,
    );
    expect(defaults).toEqual({
      assignedUserIds: [sam.id],
      awareUserIds: [alex.id],
      tags: ['errands', 'home'],
    });
    expect(boardFiltersAreActive({ person: 'all', tags: ['home'] })).toBe(true);
    expect(boardFiltersAreActive({ person: 'all', tags: [] })).toBe(false);
  });
});
