import { describe, expect, it } from 'vitest';
import { CardSchema, type Card } from '@agent-kanban/shared';
import {
  buildCardUrl,
  compareOrderedColumnCards,
  compareSnoozedCards,
  compareTodoCards,
  compareUpdatedDesc,
  cardMatchesTrelloLookup,
  extractTrelloShortLink,
  listCardComparator,
  trelloCardUrlPrefixes,
  nextMonotonicIso,
  paginateItemsByCursorAndBytes,
  parseStoredCard,
  resolveSortOrder,
  toCompactCard,
  toPublicCard,
} from '../handlers/cards.js';
import { DEFAULT_MCP_MAX_RESPONSE_BYTES, okToolResult } from '../mcp/server.js';
import { computeFieldDiff } from '../services/activity.js';
import {
  MAX_IDEMPOTENCY_KEY_LENGTH,
  buildIdempotencyDocId,
  normalizeIdempotencyKey,
} from '../services/idempotency.js';

function makeCard(overrides: Partial<Card> & { id: string }): Card {
  return CardSchema.parse({
    title: 'Sample task',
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
    links: [],
    checklists: [],
    archived: false,
    enteredStatusAt: '2026-05-01T12:00:00.000Z',
    lastTouchedAt: '2026-05-01T12:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-05-01T12:00:00.000Z',
    updatedAt: '2026-05-01T12:00:00.000Z',
    searchTokens: ['sample', 'task'],
    trelloUrl: null,
    trelloShortLink: null,
    dueSoonNotifiedAt: null,
    overdueNotifiedAt: null,
    ...overrides,
  });
}

describe('Card handler & service unit tests', () => {
  it('sorts todo cards pinned first, then priorityScore DESC (nulls last), due ASC (nulls last), then createdAt ASC', () => {
    const cards = [
      makeCard({
        id: 'c-unscored-late',
        priorityScore: null,
        due: '2026-05-05T12:00:00.000Z',
        createdAt: '2026-05-01T09:00:00.000Z',
      }),
      makeCard({
        id: 'c-unscored-nodue-early',
        priorityScore: null,
        due: null,
        createdAt: '2026-05-01T08:00:00.000Z',
      }),
      makeCard({
        id: 'c-unscored-early',
        priorityScore: null,
        due: '2026-05-03T12:00:00.000Z',
        createdAt: '2026-05-01T10:00:00.000Z',
      }),
      makeCard({
        id: 'c-score-80-b',
        priorityScore: 80,
        due: '2026-05-04T12:00:00.000Z',
        createdAt: '2026-05-01T11:00:00.000Z',
      }),
      makeCard({
        id: 'c-score-80-a',
        priorityScore: 80,
        due: '2026-05-04T12:00:00.000Z',
        createdAt: '2026-05-01T09:00:00.000Z',
      }),
      makeCard({
        id: 'c-score-95',
        priorityScore: 95,
        due: null,
        createdAt: '2026-05-02T09:00:00.000Z',
      }),
      makeCard({
        id: 'c-score-80-nodue',
        priorityScore: 80,
        due: null,
        createdAt: '2026-05-01T07:00:00.000Z',
      }),
      makeCard({
        id: 'c-pinned-score-10',
        pinned: true,
        priorityScore: 10,
        due: '2026-05-06T12:00:00.000Z',
        createdAt: '2026-05-02T09:00:00.000Z',
      }),
      makeCard({
        id: 'c-pinned-unscored',
        pinned: true,
        priorityScore: null,
        due: null,
        createdAt: '2026-05-02T10:00:00.000Z',
      }),
      makeCard({
        id: 'c-score-100',
        pinned: false,
        priorityScore: 100,
        due: null,
        createdAt: '2026-05-01T06:00:00.000Z',
      }),
    ];

    const sortedIds = [...cards].sort(compareTodoCards).map((c) => c.id);
    expect(sortedIds).toEqual([
      'c-pinned-score-10',
      'c-pinned-unscored',
      'c-score-100',
      'c-score-95',
      'c-score-80-a',
      'c-score-80-b',
      'c-score-80-nodue',
      'c-unscored-early',
      'c-unscored-late',
      'c-unscored-nodue-early',
    ]);
  });

  it('ranks a higher To-Do score ahead of sortOrder and keeps null sortOrder ahead of positions in Doing', () => {
    const manual = makeCard({ id: 'manual', sortOrder: 1000, priorityScore: 1 });
    const scored = makeCard({ id: 'scored', sortOrder: null, priorityScore: 99 });
    expect([scored, manual].sort(compareTodoCards).map((card) => card.id)).toEqual([
      'scored',
      'manual',
    ]);

    const fresh = makeCard({
      id: 'fresh',
      status: 'doing',
      sortOrder: null,
      updatedAt: '2026-05-03T00:00:00.000Z',
    });
    const placed = makeCard({
      id: 'placed',
      status: 'doing',
      sortOrder: 1000,
      updatedAt: '2026-05-04T00:00:00.000Z',
    });
    expect([placed, fresh].sort(compareOrderedColumnCards).map((card) => card.id)).toEqual([
      'fresh',
      'placed',
    ]);
  });

  it('clears sortOrder when status changes or a card is archived unless a position is explicit', () => {
    expect(
      resolveSortOrder({
        existing: 1000,
        explicit: undefined,
        statusChanged: true,
        archived: false,
      }),
    ).toBeNull();
    expect(
      resolveSortOrder({
        existing: 1000,
        explicit: 2500,
        statusChanged: true,
        archived: false,
      }),
    ).toBe(2500);
    expect(
      resolveSortOrder({
        existing: 1000,
        explicit: undefined,
        statusChanged: false,
        archived: true,
      }),
    ).toBeNull();
    expect(
      resolveSortOrder({
        existing: 1000,
        explicit: undefined,
        statusChanged: false,
        archived: false,
      }),
    ).toBe(1000);
  });

  it('picks the column comparator for an unscoped list query', () => {
    expect(
      listCardComparator({ statusFilter: ['todo'], sort: undefined, allDeferred: false }),
    ).toBe(compareTodoCards);
    expect(
      listCardComparator({ statusFilter: ['doing'], sort: undefined, allDeferred: false }),
    ).toBe(compareOrderedColumnCards);
    expect(
      listCardComparator({ statusFilter: ['blocked'], sort: undefined, allDeferred: false }),
    ).toBe(compareOrderedColumnCards);
    expect(
      listCardComparator({ statusFilter: ['done'], sort: undefined, allDeferred: false }),
    ).toBe(compareUpdatedDesc);
    expect(
      listCardComparator({ statusFilter: undefined, sort: 'priority', allDeferred: true }),
    ).toBe(compareTodoCards);
    expect(
      listCardComparator({ statusFilter: undefined, sort: undefined, allDeferred: true }),
    ).toBe(compareSnoozedCards);
  });

  it('computes field diffs using deep structural equality', () => {
    const before = {
      title: 'Fix porch light',
      tags: ['home', 'electrical'],
      priorityScore: 50,
      recurrence: { type: 'interval_after_completion', every: 30, unit: 'days' },
      due: null,
    };
    const after = {
      title: 'Fix porch light',
      tags: ['home', 'outdoor'],
      priorityScore: 75,
      recurrence: { type: 'interval_after_completion', every: 30, unit: 'days' },
      due: '2026-05-10T23:59:59.000Z',
    };

    const diff = computeFieldDiff(before, after, [
      'title',
      'tags',
      'priorityScore',
      'recurrence',
      'due',
    ]);

    expect(diff).toEqual({
      tags: { from: ['home', 'electrical'], to: ['home', 'outdoor'] },
      priorityScore: { from: 50, to: 75 },
      due: { from: null, to: '2026-05-10T23:59:59.000Z' },
    });
  });

  it('extracts Trello shortLink from standard card URLs and ignores non-Trello URLs', () => {
    expect(extractTrelloShortLink('https://trello.com/c/AbCd1234/my-task-slug')).toBe('AbCd1234');
    expect(extractTrelloShortLink('https://www.trello.com/c/xYz987')).toBe('xYz987');
    expect(extractTrelloShortLink('https://example.com/c/NotTrello')).toBeNull();
    expect(extractTrelloShortLink(null)).toBeNull();
  });

  it('builds trello.com URL prefixes for short-link lookups', () => {
    expect(trelloCardUrlPrefixes('AbCd1234')).toEqual([
      'https://trello.com/c/AbCd1234',
      'https://www.trello.com/c/AbCd1234',
      'http://trello.com/c/AbCd1234',
      'http://www.trello.com/c/AbCd1234',
    ]);
  });

  it('matches Trello lookups by stored short link or URL without treating a longer link as the same', () => {
    const stored = makeCard({
      id: 'card-stored',
      trelloShortLink: 'AbCd1234',
      trelloUrl: 'https://trello.com/c/AbCd1234/original',
    });
    const urlOnly = makeCard({
      id: 'card-url-only',
      trelloShortLink: null,
      trelloUrl: 'https://www.trello.com/c/AbCd1234/legacy',
    });
    const longer = makeCard({
      id: 'card-longer',
      trelloShortLink: null,
      trelloUrl: 'https://trello.com/c/AbCd12345/other',
    });

    expect(cardMatchesTrelloLookup(stored, { shortLink: 'AbCd1234' })).toBe(true);
    expect(
      cardMatchesTrelloLookup(urlOnly, {
        url: 'https://trello.com/c/AbCd1234/different-slug',
      }),
    ).toBe(true);
    expect(cardMatchesTrelloLookup(longer, { shortLink: 'AbCd1234' })).toBe(false);
    expect(
      cardMatchesTrelloLookup(stored, {
        shortLink: 'AbCd1234',
        url: 'https://example.test/not-the-card',
      }),
    ).toBe(false);
  });

  it('guarantees monotonic updatedAt timestamps across same-millisecond writes', () => {
    const prev = '2026-05-01T12:00:00.500Z';
    expect(nextMonotonicIso(prev, new Date('2026-05-01T12:00:00.500Z'))).toBe(
      '2026-05-01T12:00:00.501Z',
    );
    expect(nextMonotonicIso(prev, new Date('2026-05-01T12:00:00.400Z'))).toBe(
      '2026-05-01T12:00:00.501Z',
    );
    expect(nextMonotonicIso(prev, new Date('2026-05-01T12:00:01.000Z'))).toBe(
      '2026-05-01T12:00:01.000Z',
    );
  });

  it('normalizes Idempotency-Key headers and scopes document IDs per ownerUserId', () => {
    expect(normalizeIdempotencyKey(undefined)).toBeUndefined();
    expect(normalizeIdempotencyKey('  req-key-123  ')).toBe('req-key-123');
    expect(() => normalizeIdempotencyKey('   ')).toThrow(/cannot be empty/);
    expect(() => normalizeIdempotencyKey('k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1))).toThrow(
      /exceeds/,
    );

    const alexDocId = buildIdempotencyDocId('cards.create', 'user-alex', 'same-key');
    const samDocId = buildIdempotencyDocId('cards.create', 'user-sam', 'same-key');
    expect(alexDocId).toMatch(/^cards\.create_[a-f0-9]{64}$/);
    expect(samDocId).toMatch(/^cards\.create_[a-f0-9]{64}$/);
    expect(alexDocId).not.toBe(samDocId);
  });

  it('strips searchTokens in toPublicCard and builds card URLs', () => {
    const card = makeCard({ id: 'card-abc', searchTokens: ['sample', 'task'] });
    const pub = toPublicCard(card, new Set(card.linkedNoteIds));
    expect('searchTokens' in pub).toBe(false);
    expect(pub.linkedNoteIds).toEqual([]);
    const hidden = makeCard({
      id: 'card-hidden-link',
      linkedNoteIds: ['note-secret', 'note-visible'],
    });
    expect(toPublicCard(hidden, new Set(['note-visible'])).linkedNoteIds).toEqual(['note-visible']);
    expect('searchTokens' in pub).toBe(false);
    expect(pub.id).toBe('card-abc');
    expect(buildCardUrl('card-abc')).toBe('/cards/card-abc');
    expect(buildCardUrl('card-abc', 'https://kanban.example.test/')).toBe(
      'https://kanban.example.test/cards/card-abc',
    );
  });

  it('returns complete structured RESPONSE_TOO_LARGE JSON instead of truncating oversized MCP payloads', () => {
    const small = okToolResult({ ok: true });
    expect('isError' in small).toBe(false);
    expect(JSON.parse(small.content[0]!.text)).toEqual({ ok: true });

    const oversizedPayload = {
      cards: [{ id: 'card-big', description: 'x'.repeat(DEFAULT_MCP_MAX_RESPONSE_BYTES + 2000) }],
    };
    const oversized = okToolResult(oversizedPayload);
    expect(oversized.isError).toBe(true);
    const parsed = JSON.parse(oversized.content[0]!.text) as {
      error: { code: string; details: { sizeBytes: number; maxBytes: number } };
    };
    expect(parsed.error.code).toBe('RESPONSE_TOO_LARGE');
    expect(parsed.error.details.sizeBytes).toBeGreaterThan(DEFAULT_MCP_MAX_RESPONSE_BYTES);
    expect(parsed.error.details.maxBytes).toBe(DEFAULT_MCP_MAX_RESPONSE_BYTES);
  });

  it('projects compact cards and paginates by cursor and byte budget without duplicates', () => {
    const cards = Array.from({ length: 10 }, (_, idx) =>
      makeCard({
        id: `card-${idx}`,
        title: `Task ${idx}`,
        description: 'z'.repeat(300),
      }),
    );
    const compact = cards.map(toCompactCard);
    expect('description' in compact[0]!).toBe(false);
    expect('searchTokens' in compact[0]!).toBe(false);
    expect(compact[0]).toMatchObject({
      id: 'card-0',
      title: 'Task 0',
      status: 'todo',
      priorityScore: null,
      due: null,
      actionableFrom: null,
      trelloShortLink: null,
    });

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = paginateItemsByCursorAndBytes(compact, {
        limit: 4,
        cursor,
        maxBytes: 900,
        baseOverheadBytes: 100,
      });
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);

    expect(seen).toEqual(cards.map((c) => c.id));
  });

  it('reads a stored card that omits actionableFrom as null and keeps a set value on compact rows', () => {
    const stored = makeCard({ id: 'card-legacy' });
    const raw = { ...stored } as Record<string, unknown>;
    delete raw.actionableFrom;
    expect(parseStoredCard('card-legacy', raw).actionableFrom).toBeNull();

    const waiting = makeCard({
      id: 'card-waiting',
      actionableFrom: '2026-12-15T14:00:00.000Z',
    });
    expect(toCompactCard(waiting).actionableFrom).toBe('2026-12-15T14:00:00.000Z');
    expect(toPublicCard(waiting, new Set()).actionableFrom).toBe('2026-12-15T14:00:00.000Z');
  });
});
