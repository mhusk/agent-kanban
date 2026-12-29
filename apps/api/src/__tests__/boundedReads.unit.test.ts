import { describe, expect, it } from 'vitest';
import {
  ActivitySchema,
  CardSchema,
  EventSchema,
  HouseholdNoteSchema,
  type Activity,
  type Card,
  type Event,
  type EventType,
  type HouseholdNote,
} from '@agent-kanban/shared';
import type { Firestore } from 'firebase-admin/firestore';
import { listEventsHandler } from '../handlers/events.js';
import {
  listCardActivityHandler,
  listCardsHandler,
  listRecurringCardsHandler,
  searchCardsHandler,
} from '../handlers/cards.js';
import { exportNotesHandler, listNotesHandler, searchNotesHandler } from '../handlers/notes.js';
import { DEFAULT_MCP_MAX_RESPONSE_BYTES, okToolResult } from '../mcp/server.js';
import type { AuthContext } from '../types/express.js';

const alex: AuthContext = {
  userId: 'user-alex',
  ownerUserId: 'user-alex',
  role: 'member',
  actorType: 'human',
  displayName: 'Alex Rivera',
  handle: 'alex',
  email: 'alex@example.test',
  workosUserId: null,
};

interface StoredDoc {
  id: string;
  data: Record<string, unknown>;
}

interface Filter {
  field: string;
  op: 'array-contains' | '==' | '>';
  value: unknown;
}

interface Order {
  field: string;
  dir: 'asc' | 'desc';
}

class FakeQuery {
  private readonly filters: Filter[] = [];
  private readonly orders: Order[] = [];
  private limitN: number | undefined;
  private cursor: StoredDoc | undefined;
  private cursorApplied = false;

  constructor(
    private readonly docs: readonly StoredDoc[],
    private readonly limits: number[],
    private readonly unbounded: boolean,
  ) {}

  where(field: string, op: Filter['op'], value: unknown): this {
    if (this.cursorApplied) {
      throw new Error(
        'Cannot specify a where() filter after calling startAt(), startAfter(), endBefore() or endAt().',
      );
    }
    this.filters.push({ field, op, value });
    return this;
  }

  orderBy(field: string, dir: 'asc' | 'desc' = 'asc'): this {
    this.orders.push({ field, dir });
    return this;
  }

  limit(count: number): this {
    this.limitN = count;
    return this;
  }

  startAfter(snap: { id: string; data?: () => Record<string, unknown> | undefined }): this {
    this.cursorApplied = true;
    this.cursor = { id: snap.id, data: snap.data?.() ?? {} };
    return this;
  }

  async get(): Promise<{
    docs: Array<{ id: string; data: () => Record<string, unknown> }>;
    size: number;
  }> {
    if (this.limitN === undefined && !this.unbounded) {
      throw new Error('unbounded query');
    }
    if (this.limitN !== undefined) {
      this.limits.push(this.limitN);
    }
    let rows = this.docs.filter((doc) => this.filters.every((filter) => matches(doc, filter)));
    rows = [...rows].sort((left, right) => compareDocs(left, right, this.orders));
    if (this.cursor !== undefined) {
      const cursor = this.cursor;
      rows = rows.filter((doc) => compareDocs(doc, cursor, this.orders) > 0);
    }
    if (this.limitN !== undefined) {
      rows = rows.slice(0, this.limitN);
    }
    return {
      size: rows.length,
      docs: rows.map((doc) => ({
        id: doc.id,
        data: () => doc.data,
      })),
    };
  }
}

function matches(doc: StoredDoc, filter: Filter): boolean {
  const value = doc.data[filter.field];
  switch (filter.op) {
    case 'array-contains':
      return Array.isArray(value) && value.includes(filter.value);
    case '==':
      return value === filter.value;
    case '>':
      return typeof value === 'string' && typeof filter.value === 'string' && value > filter.value;
    default: {
      const unsupported: never = filter.op;
      throw new Error(`Unsupported filter ${String(unsupported)}`);
    }
  }
}

function compareDocs(left: StoredDoc, right: StoredDoc, orders: readonly Order[]): number {
  for (const order of orders) {
    const leftValue = left.data[order.field];
    const rightValue = right.data[order.field];
    if (leftValue === rightValue) {
      continue;
    }
    const leftText = typeof leftValue === 'string' ? leftValue : '';
    const rightText = typeof rightValue === 'string' ? rightValue : '';
    if (leftText === rightText) {
      continue;
    }
    const ascending = leftText < rightText ? -1 : 1;
    return order.dir === 'asc' ? ascending : -ascending;
  }
  if (left.id === right.id) {
    return 0;
  }
  const idAscending = left.id < right.id ? -1 : 1;
  const lastDir = orders[orders.length - 1]?.dir ?? 'asc';
  return lastDir === 'asc' ? idAscending : -idAscending;
}

function createFakeDb(
  seed: Record<string, StoredDoc[]>,
  options?: { unbounded?: boolean },
): { db: Firestore; limits: number[] } {
  const limits: number[] = [];
  const unbounded = options?.unbounded === true;
  const db = {
    collection(name: string) {
      const docs = seed[name] ?? [];
      return {
        where(field: string, op: Filter['op'], value: unknown) {
          return new FakeQuery(docs, limits, unbounded).where(field, op, value);
        },
        orderBy(field: string, dir: 'asc' | 'desc') {
          return new FakeQuery(docs, limits, unbounded).orderBy(field, dir);
        },
        doc(id: string) {
          return {
            async get() {
              const found = docs.find((doc) => doc.id === id);
              return {
                id,
                exists: found !== undefined,
                data: () => found?.data,
              };
            },
          };
        },
        async get() {
          throw new Error(`unbounded collection read: ${name}`);
        },
      };
    },
  };
  return { db: db as unknown as Firestore, limits };
}

function makeEvent(
  id: string,
  type: EventType,
  createdAt: string,
  visibleToUserIds: string[] = ['user-alex'],
  payload: Record<string, unknown> = {},
): Event {
  return EventSchema.parse({
    id,
    type,
    cardId: 'card-1',
    visibleToUserIds,
    actor: { actorType: 'human', actorId: 'user-alex' },
    note: null,
    payload,
    createdAt,
    deliveries: {},
  });
}

function makeActivity(overrides: Partial<Activity> & { id: string }): Activity {
  return ActivitySchema.parse({
    cardId: 'card-1',
    visibleToUserIds: ['user-alex'],
    actorType: 'human',
    actorId: 'user-alex',
    action: 'card.updated',
    diff: {},
    note: null,
    createdAt: '2026-06-01T00:00:00.000Z',
    ...overrides,
  });
}

function makeNote(overrides: Partial<HouseholdNote> & { id: string }): HouseholdNote {
  return HouseholdNoteSchema.parse({
    title: `Note ${overrides.id}`,
    body: 'River notes',
    tags: [],
    linkedNoteIds: [],
    linkedCardIds: [],
    assignedUserIds: ['user-alex'],
    awareUserIds: [],
    visibleToUserIds: ['user-alex'],
    archived: false,
    createdAt: '2026-05-01T12:00:00.000Z',
    updatedAt: '2026-05-01T12:00:00.000Z',
    createdBy: { actorType: 'human', actorId: 'user-alex' },
    updatedBy: { actorType: 'human', actorId: 'user-alex' },
    searchTokens: ['river', 'notes'],
    ...overrides,
  });
}

function makeCard(overrides: Partial<Card> & { id: string }): Card {
  return CardSchema.parse({
    title: `Card ${overrides.id}`,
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
    searchTokens: ['garden', 'hose'],
    trelloUrl: null,
    trelloShortLink: null,
    dueSoonNotifiedAt: null,
    overdueNotifiedAt: null,
    ...overrides,
  });
}

function store<T extends { id: string }>(rows: readonly T[]): StoredDoc[] {
  return rows.map((row) => ({ id: row.id, data: { ...row } }));
}

describe('bounded Firestore reads', () => {
  it('applies event type and limit in the query and still pages every match', async () => {
    const events = [
      makeEvent('evt-1', 'card.created', '2026-06-01T00:00:00.000Z'),
      makeEvent('evt-2', 'card.updated', '2026-06-01T00:00:01.000Z'),
      makeEvent('evt-3', 'card.created', '2026-06-01T00:00:02.000Z'),
      makeEvent('evt-4', 'card.updated', '2026-06-01T00:00:03.000Z'),
      makeEvent('evt-5', 'card.updated', '2026-06-01T00:00:04.000Z', ['user-sam']),
    ];
    const { db, limits } = createFakeDb({ events: store(events) });

    const first = await listEventsHandler(alex, { type: 'card.updated', limit: 1 }, { db });
    expect(first.events.map((event) => event.id)).toEqual(['evt-2']);
    expect(first.hasMore).toBe(true);

    const second = await listEventsHandler(
      alex,
      { type: 'card.updated', limit: 1, since: first.nextCursor },
      { db },
    );
    expect(second.events.map((event) => event.id)).toEqual(['evt-4']);
    expect(second.hasMore).toBe(false);
    expect(limits).toEqual([2, 2]);
  });

  it('keeps an unfiltered event page inside limit + 1', async () => {
    const events = [0, 1, 2, 3].map((index) =>
      makeEvent(`evt-${index}`, 'card.created', `2026-06-01T00:00:0${index}.000Z`),
    );
    const { db, limits } = createFakeDb({ events: store(events) });
    const page = await listEventsHandler(alex, { limit: 2 }, { db });
    expect(page.events.map((event) => event.id)).toEqual(['evt-0', 'evt-1']);
    expect(page.hasMore).toBe(true);
    expect(limits).toEqual([3]);
  });

  it('returns the same note search pages when the visible set fits in one scan', async () => {
    const notes = [
      makeNote({ id: 'note-old', updatedAt: '2026-05-01T00:00:00.000Z' }),
      makeNote({ id: 'note-new', updatedAt: '2026-05-03T00:00:00.000Z' }),
      makeNote({
        id: 'note-hidden',
        updatedAt: '2026-05-04T00:00:00.000Z',
        visibleToUserIds: ['user-sam'],
        assignedUserIds: ['user-sam'],
      }),
    ];
    const { db, limits } = createFakeDb({ notes: store(notes) });
    const page = await searchNotesHandler(alex, { q: 'river' }, { db, maxPageBytes: undefined });
    expect(page.notes.map((note) => note.id)).toEqual(['note-new', 'note-old']);
    expect(page.hasMore).toBe(false);
    expect(page.totalCount).toBe(2);
    expect(page.returned).toBe(2);
    expect(limits).toEqual([201]);
  });

  it('continues a note search past the scan cap, including a window with no hits', async () => {
    const notes = [
      makeNote({
        id: 'note-1',
        updatedAt: '2026-05-01T00:00:00.000Z',
        searchTokens: ['river'],
      }),
      makeNote({
        id: 'note-2',
        updatedAt: '2026-05-02T00:00:00.000Z',
        searchTokens: ['river'],
      }),
      makeNote({
        id: 'note-3',
        updatedAt: '2026-05-03T00:00:00.000Z',
        searchTokens: ['other'],
      }),
      makeNote({
        id: 'note-4',
        updatedAt: '2026-05-04T00:00:00.000Z',
        searchTokens: ['other'],
      }),
      makeNote({
        id: 'note-archived',
        updatedAt: '2026-05-05T00:00:00.000Z',
        archived: true,
        searchTokens: ['river'],
      }),
    ];
    const { db, limits } = createFakeDb({ notes: store(notes) });
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 6; pageNumber += 1) {
      const page = await searchNotesHandler(
        alex,
        { q: 'river', limit: 10, cursor },
        { db, maxDocsScanned: 2, maxPageBytes: undefined },
      );
      ids.push(...page.notes.map((note) => note.id));
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(page.nextCursor).toEqual(expect.any(String));
      cursor = page.nextCursor ?? undefined;
      if (pageNumber === 5) {
        throw new Error('search paging did not finish');
      }
    }
    expect(ids).toEqual(['note-2', 'note-1']);
    expect(limits.every((limit) => limit === 3)).toBe(true);
    expect(limits.length).toBeGreaterThan(1);
  });

  it('pages inside a scan window and then continues to older notes', async () => {
    const notes = [1, 2, 3, 4, 5].map((index) =>
      makeNote({
        id: `note-${index}`,
        updatedAt: `2026-05-0${index}T00:00:00.000Z`,
      }),
    );
    const { db, limits } = createFakeDb({ notes: store(notes) });
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 8; pageNumber += 1) {
      const page = await searchNotesHandler(
        alex,
        { q: 'river', limit: 1, cursor },
        { db, maxDocsScanned: 3, maxPageBytes: undefined },
      );
      expect(page.notes).toHaveLength(1);
      ids.push(...page.notes.map((note) => note.id));
      if (!page.hasMore) {
        break;
      }
      cursor = page.nextCursor ?? undefined;
      if (pageNumber === 7) {
        throw new Error('in-window paging did not finish');
      }
    }
    expect(ids).toEqual(['note-5', 'note-4', 'note-3', 'note-2', 'note-1']);
    expect(limits.every((limit) => limit === 4)).toBe(true);
  });

  it('pages note export and list across the scan cap without dropping notes', async () => {
    const notes = [1, 2, 3, 4].map((index) =>
      makeNote({
        id: `note-${index}`,
        updatedAt: `2026-05-0${index}T00:00:00.000Z`,
      }),
    );
    const exportedDb = createFakeDb({ notes: store(notes) });
    const exportedIds: string[] = [];
    let exportCursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 6; pageNumber += 1) {
      const page = await exportNotesHandler(
        alex,
        { limit: 10, cursor: exportCursor },
        { db: exportedDb.db, maxDocsScanned: 2, maxPageBytes: undefined },
      );
      exportedIds.push(...page.notes.map((note) => note.id));
      if (!page.hasMore) {
        break;
      }
      exportCursor = page.nextCursor ?? undefined;
    }
    expect(exportedIds).toEqual(['note-4', 'note-3', 'note-2', 'note-1']);
    expect(exportedDb.limits.every((limit) => limit === 3)).toBe(true);

    const listedDb = createFakeDb({ notes: store(notes) });
    const listedIds: string[] = [];
    let listCursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 6; pageNumber += 1) {
      const page = await listNotesHandler(
        alex,
        { cursor: listCursor },
        { db: listedDb.db, maxDocsScanned: 2 },
      );
      listedIds.push(...page.notes.map((note) => note.id));
      if (!page.hasMore) {
        expect(page.limit).toBeNull();
        break;
      }
      expect(page.nextCursor).toEqual(expect.any(String));
      listCursor = page.nextCursor ?? undefined;
    }
    expect(listedIds).toEqual(['note-4', 'note-3', 'note-2', 'note-1']);
    expect(listedDb.limits.every((limit) => limit <= 3)).toBe(true);
  });

  it('keeps a small card search response as { cards } and pages a larger one', async () => {
    const small = [
      makeCard({ id: 'card-old', updatedAt: '2026-05-01T00:00:00.000Z' }),
      makeCard({ id: 'card-new', updatedAt: '2026-05-02T00:00:00.000Z' }),
    ];
    const smallDb = createFakeDb({ cards: store(small) });
    const smallResult = await searchCardsHandler(alex, { q: 'hose' }, { db: smallDb.db });
    expect(Object.keys(smallResult)).toEqual(['cards']);
    expect(smallResult.cards.map((card) => card.id)).toEqual(['card-new', 'card-old']);
    expect(smallDb.limits).toEqual([201]);

    const large = [
      makeCard({ id: 'card-1', updatedAt: '2026-05-01T00:00:00.000Z' }),
      makeCard({ id: 'card-2', updatedAt: '2026-05-02T00:00:00.000Z' }),
      makeCard({
        id: 'card-3',
        updatedAt: '2026-05-03T00:00:00.000Z',
        searchTokens: ['other'],
      }),
      makeCard({ id: 'card-4', updatedAt: '2026-05-04T00:00:00.000Z' }),
      makeCard({
        id: 'card-hidden',
        updatedAt: '2026-05-05T00:00:00.000Z',
        visibleToUserIds: ['user-sam'],
        assignedUserIds: ['user-sam'],
      }),
    ];
    const largeDb = createFakeDb({ cards: store(large) });
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 6; pageNumber += 1) {
      const page = await searchCardsHandler(
        alex,
        { q: 'hose', ...(cursor !== undefined ? { cursor } : {}) },
        { db: largeDb.db, maxDocsScanned: 2 },
      );
      ids.push(...page.cards.map((card) => card.id));
      if (page.hasMore !== true) {
        break;
      }
      expect(page.nextCursor).toEqual(expect.any(String));
      cursor = page.nextCursor ?? undefined;
    }
    expect(ids).toEqual(['card-4', 'card-2', 'card-1']);
    expect(largeDb.limits.every((limit) => limit === 3)).toBe(true);
    expect(largeDb.limits.length).toBeGreaterThan(1);
  });

  it('pages a broad card search inside the MCP response budget without dropping matches', async () => {
    const cards = Array.from({ length: 40 }, (_, index) =>
      makeCard({
        id: `card-${String(index).padStart(2, '0')}`,
        title: `Card ${String(index).padStart(2, '0')}`,
        description: `card ${'detail '.repeat(280)}`,
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString(),
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString(),
        searchTokens: ['card', 'detail'],
      }),
    );
    cards.push(
      makeCard({
        id: 'card-archived',
        title: 'Archived card',
        description: `card ${'detail '.repeat(280)}`,
        archived: true,
        updatedAt: '2026-02-01T00:00:00.000Z',
        createdAt: '2026-02-01T00:00:00.000Z',
        searchTokens: ['card', 'detail'],
      }),
      makeCard({
        id: 'card-hidden',
        title: 'Hidden card',
        description: 'card secret',
        updatedAt: '2026-03-01T00:00:00.000Z',
        visibleToUserIds: ['user-sam'],
        assignedUserIds: ['user-sam'],
        searchTokens: ['card', 'detail'],
      }),
      makeCard({
        id: 'card-other',
        title: 'Other topic',
        description: 'plumbing only',
        updatedAt: '2026-04-01T00:00:00.000Z',
        searchTokens: ['plumbing'],
      }),
    );
    const { db } = createFakeDb({ cards: store(cards) });
    const mcpDeps = { db, defaultLimit: 25, maxPageBytes: 15_000 };
    const unpaged = await searchCardsHandler(alex, { q: 'card', archived: 'all' }, { db });
    const unpagedBytes = Buffer.byteLength(JSON.stringify(unpaged), 'utf8');
    expect(unpagedBytes).toBeGreaterThan(DEFAULT_MCP_MAX_RESPONSE_BYTES);

    const ids: string[] = [];
    let cursor: string | undefined;
    let firstPageBytes = 0;
    for (let pageNumber = 0; pageNumber < 20; pageNumber += 1) {
      const page = await searchCardsHandler(
        alex,
        { q: 'card', archived: 'all', ...(cursor !== undefined ? { cursor } : {}) },
        mcpDeps,
      );
      const raw = JSON.stringify(page);
      const bytes = Buffer.byteLength(raw, 'utf8');
      if (pageNumber === 0) {
        firstPageBytes = bytes;
        expect(page.hasMore).toBe(true);
        expect(page.nextCursor).toEqual(expect.any(String));
      }
      expect(bytes).toBeLessThanOrEqual(DEFAULT_MCP_MAX_RESPONSE_BYTES);
      expect(okToolResult(page).isError).not.toBe(true);
      expect(page.cards.length).toBeGreaterThan(0);
      for (const card of page.cards) {
        expect(card.textTrimmed).toBeUndefined();
        expect(card.description.length).toBeGreaterThan(200);
      }
      ids.push(...page.cards.map((card) => card.id));
      if (page.hasMore !== true) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      cursor = page.nextCursor ?? undefined;
      if (pageNumber === 19) {
        throw new Error('broad card search paging did not finish');
      }
    }

    const expected = cards
      .filter(
        (card) =>
          card.visibleToUserIds.includes(alex.ownerUserId) && card.searchTokens.includes('card'),
      )
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
    expect(ids).toEqual(expected.map((card) => card.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(firstPageBytes).toBeLessThanOrEqual(15_000 + 800);
  });

  it('trims one oversized card hit so the search page still fits and keeps every match', async () => {
    const hugeChecklist = {
      id: 'chk-1',
      title: 'Steps',
      items: Array.from({ length: 60 }, (_, index) => ({
        id: `item-${String(index).padStart(2, '0')}`,
        text: 'x'.repeat(400),
        checked: false,
        declined: false,
        due: null,
      })),
    };
    const cards = [
      makeCard({
        id: 'card-huge',
        title: 'Huge needle card',
        description: `${'a'.repeat(19_000)} needle`,
        checklists: [hugeChecklist],
        updatedAt: '2026-06-02T00:00:00.000Z',
        createdAt: '2026-06-02T00:00:00.000Z',
        searchTokens: ['needle'],
      }),
      ...Array.from({ length: 6 }, (_, index) =>
        makeCard({
          id: `card-small-${index}`,
          title: `Needle ${index}`,
          description: 'needle in a short note',
          updatedAt: new Date(Date.UTC(2026, 5, 1, 0, index, 0)).toISOString(),
          createdAt: new Date(Date.UTC(2026, 5, 1, 0, index, 0)).toISOString(),
          searchTokens: ['needle'],
        }),
      ),
    ];
    const { db } = createFakeDb({ cards: store(cards) });
    const unpaged = await searchCardsHandler(alex, { q: 'needle' }, { db });
    const unpagedBytes = Buffer.byteLength(JSON.stringify(unpaged), 'utf8');
    expect(unpagedBytes).toBeGreaterThan(DEFAULT_MCP_MAX_RESPONSE_BYTES);

    const ids: string[] = [];
    let cursor: string | undefined;
    let sawTrimmed = false;
    for (let pageNumber = 0; pageNumber < 10; pageNumber += 1) {
      const page = await searchCardsHandler(
        alex,
        { q: 'needle', ...(cursor !== undefined ? { cursor } : {}) },
        { db, defaultLimit: 25, maxPageBytes: 15_000 },
      );
      const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      expect(bytes).toBeLessThanOrEqual(DEFAULT_MCP_MAX_RESPONSE_BYTES);
      expect(okToolResult(page).isError).not.toBe(true);
      const huge = page.cards.find((card) => card.id === 'card-huge');
      if (huge !== undefined) {
        sawTrimmed = true;
        expect(huge.textTrimmed).toBe(true);
        expect(huge.description.toLowerCase()).toContain('needle');
        expect(huge.description.length).toBeLessThanOrEqual(200);
        expect(huge.checklists).toEqual([]);
      }
      ids.push(...page.cards.map((card) => card.id));
      if (page.hasMore !== true) {
        break;
      }
      cursor = page.nextCursor ?? undefined;
    }

    expect(sawTrimmed).toBe(true);
    expect(ids).toEqual([
      'card-huge',
      'card-small-5',
      'card-small-4',
      'card-small-3',
      'card-small-2',
      'card-small-1',
      'card-small-0',
    ]);
  });

  it('pages a broad note search inside the MCP budget and trims an oversized tag list', async () => {
    const longTag = (index: number): string =>
      `${String(index).padStart(4, '0')}${'t'.repeat(45)}`.slice(0, 50);
    const notes = Array.from({ length: 24 }, (_, index) =>
      makeNote({
        id: `note-${String(index).padStart(2, '0')}`,
        title: `${'River note '.repeat(12)}${index}`.slice(0, 300),
        body: `river ${'body '.repeat(400)}`,
        tags: Array.from({ length: 16 }, (_, tagIndex) => longTag(index * 20 + tagIndex)),
        updatedAt: new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString(),
        searchTokens: ['river'],
      }),
    );
    notes.push(
      makeNote({
        id: 'note-tags',
        title: 'River tag bomb',
        body: `river ${'body '.repeat(400)}`,
        tags: Array.from({ length: 400 }, (_, tagIndex) => longTag(10_000 + tagIndex)),
        updatedAt: '2026-08-01T00:00:00.000Z',
        searchTokens: ['river'],
      }),
    );
    const { db } = createFakeDb({ notes: store(notes) });
    const ids: string[] = [];
    let cursor: string | undefined;
    let firstPageBytes = 0;
    let trimmedTags = -1;
    for (let pageNumber = 0; pageNumber < 12; pageNumber += 1) {
      const page = await searchNotesHandler(
        alex,
        { q: 'river', ...(cursor !== undefined ? { cursor } : {}) },
        { db, defaultLimit: 25, maxPageBytes: 15_000 },
      );
      const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      if (pageNumber === 0) {
        firstPageBytes = bytes;
        expect(page.hasMore).toBe(true);
      }
      expect(bytes).toBeLessThanOrEqual(DEFAULT_MCP_MAX_RESPONSE_BYTES);
      expect(okToolResult(page).isError).not.toBe(true);
      expect(page.notes.length).toBeGreaterThan(0);
      const bomb = page.notes.find((note) => note.id === 'note-tags');
      if (bomb !== undefined) {
        expect(bomb.textTrimmed).toBe(true);
        expect(bomb.tags.length).toBeLessThan(400);
        expect(bomb.excerpt.toLowerCase()).toContain('river');
        trimmedTags = bomb.tags.length;
      }
      ids.push(...page.notes.map((note) => note.id));
      if (page.hasMore !== true) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      cursor = page.nextCursor ?? undefined;
      if (pageNumber === 11) {
        throw new Error('broad note search paging did not finish');
      }
    }

    const expected = [...notes].sort(
      (left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
    );
    expect(ids).toEqual(expected.map((note) => note.id));
    expect(trimmedTags).toBeGreaterThanOrEqual(0);
    expect(firstPageBytes).toBeLessThanOrEqual(15_000 + 800);
  });

  it('keeps a card search page under the MCP cap when a hit has an unbounded URL', async () => {
    const longUrl = `https://example.test/?q=${'u'.repeat(30_000)}`;
    const { db } = createFakeDb({
      cards: store([
        makeCard({
          id: 'card-url',
          title: 'Hose link',
          description: 'hose',
          trelloUrl: longUrl,
          updatedAt: '2026-06-02T00:00:00.000Z',
          searchTokens: ['hose'],
        }),
        makeCard({
          id: 'card-short',
          title: 'Hose short',
          description: 'hose',
          updatedAt: '2026-06-01T00:00:00.000Z',
          searchTokens: ['hose'],
        }),
      ]),
    });
    const ids: string[] = [];
    let cursor: string | undefined;
    let trimmedUrl = false;
    for (let pageNumber = 0; pageNumber < 5; pageNumber += 1) {
      const page = await searchCardsHandler(
        alex,
        { q: 'hose', ...(cursor !== undefined ? { cursor } : {}) },
        { db, defaultLimit: 25, maxPageBytes: 15_000 },
      );
      const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      expect(bytes).toBeLessThanOrEqual(DEFAULT_MCP_MAX_RESPONSE_BYTES);
      expect(okToolResult(page).isError).not.toBe(true);
      const urlHit = page.cards.find((card) => card.id === 'card-url');
      if (urlHit !== undefined) {
        trimmedUrl = true;
        expect(urlHit.textTrimmed).toBe(true);
        expect(urlHit.trelloUrl?.length ?? 0).toBeLessThan(longUrl.length);
      }
      ids.push(...page.cards.map((card) => card.id));
      if (page.hasMore !== true) {
        break;
      }
      cursor = page.nextCursor ?? undefined;
    }
    expect(trimmedUrl).toBe(true);
    expect(ids).toEqual(['card-url', 'card-short']);
  });

  it('pages get_activity inside the MCP cap and trims a long diff', async () => {
    const card = makeCard({ id: 'card-1', title: 'Garden hose' });
    const activity = [
      makeActivity({
        id: 'act-huge',
        createdAt: '2026-08-01T00:00:00.000Z',
        diff: { description: { from: '', to: 'x'.repeat(20_000) } },
      }),
      ...Array.from({ length: 30 }, (_, index) =>
        makeActivity({
          id: `act-${String(index).padStart(2, '0')}`,
          createdAt: new Date(Date.UTC(2026, 5, 1, 0, index, 0)).toISOString(),
          note: `note ${index}`,
        }),
      ),
    ];
    const { db } = createFakeDb({ cards: store([card]), activity: store(activity) });
    const rest = await listCardActivityHandler(alex, 'card-1', {}, { db });
    expect(JSON.stringify(rest.activity[0]?.diff)).toContain('x'.repeat(20_000));
    expect(Buffer.byteLength(JSON.stringify(rest), 'utf8')).toBeGreaterThan(
      DEFAULT_MCP_MAX_RESPONSE_BYTES,
    );

    const ids: string[] = [];
    let cursor: string | undefined;
    let sawTrimmed = false;
    for (let pageNumber = 0; pageNumber < 40; pageNumber += 1) {
      const page = await listCardActivityHandler(
        alex,
        'card-1',
        {
          limit: 100,
          ...(cursor !== undefined ? { cursor } : {}),
        },
        { db, defaultLimit: 25, maxPageBytes: 15_000 },
      );
      const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      expect(bytes).toBeLessThanOrEqual(DEFAULT_MCP_MAX_RESPONSE_BYTES);
      expect(okToolResult(page).isError).not.toBe(true);
      expect(page.returned).toBe(page.activity.length);
      expect(page.activity.length).toBeGreaterThan(0);
      const huge = page.activity.find((entry) => entry.id === 'act-huge');
      if (huge !== undefined) {
        sawTrimmed = true;
        expect(huge.textTrimmed).toBe(true);
        expect(JSON.stringify(huge.diff).length).toBeLessThan(20_000);
      }
      ids.push(...page.activity.map((entry) => entry.id));
      if (page.hasMore !== true) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      cursor = page.nextCursor ?? undefined;
      if (pageNumber === 39) {
        throw new Error('activity paging did not finish');
      }
    }

    const expected = [...activity].sort(
      (left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt),
    );
    expect(ids).toEqual(expected.map((entry) => entry.id));
    expect(sawTrimmed).toBe(true);
  });

  it('pages list_events inside the MCP cap, accepts cursor, and keeps the poll watermark', async () => {
    const events = [
      makeEvent('evt-huge', 'card.updated', '2026-06-01T00:00:00.000Z', ['user-alex'], {
        diff: { description: { from: '', to: 'y'.repeat(20_000) } },
      }),
      ...Array.from({ length: 30 }, (_, index) =>
        makeEvent(
          `evt-${String(index).padStart(2, '0')}`,
          'card.updated',
          new Date(Date.UTC(2026, 6, 1, 0, index, 0)).toISOString(),
        ),
      ),
    ];
    const { db } = createFakeDb({ events: store(events) });
    const mcpDeps = { db, defaultLimit: 25, maxPageBytes: 15_000 };
    await expect(
      listEventsHandler(alex, { since: 'evt-00', cursor: 'evt-01' }, mcpDeps),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    const ids: string[] = [];
    let cursor: string | undefined;
    let sawTrimmed = false;
    for (let pageNumber = 0; pageNumber < 40; pageNumber += 1) {
      const page = await listEventsHandler(
        alex,
        cursor !== undefined ? { cursor, limit: 100 } : { limit: 100 },
        mcpDeps,
      );
      const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      expect(bytes).toBeLessThanOrEqual(DEFAULT_MCP_MAX_RESPONSE_BYTES);
      expect(okToolResult(page).isError).not.toBe(true);
      expect(page.returned).toBe(page.events.length);
      const huge = page.events.find((event) => event.id === 'evt-huge');
      if (huge !== undefined) {
        sawTrimmed = true;
        expect(huge.textTrimmed).toBe(true);
        expect(JSON.stringify(huge.payload).length).toBeLessThan(20_000);
      }
      ids.push(...page.events.map((event) => event.id));
      if (page.hasMore !== true) {
        expect(page.nextCursor).toBe(page.events[page.events.length - 1]?.id ?? null);
        break;
      }
      cursor = page.nextCursor ?? undefined;
      if (pageNumber === 39) {
        throw new Error('event paging did not finish');
      }
    }

    expect(ids).toEqual(events.map((event) => event.id));
    expect(sawTrimmed).toBe(true);

    const first = await listEventsHandler(alex, { limit: 1 }, mcpDeps);
    const byCursor = await listEventsHandler(alex, { cursor: first.nextCursor, limit: 1 }, mcpDeps);
    const bySince = await listEventsHandler(alex, { since: first.nextCursor, limit: 1 }, mcpDeps);
    expect(byCursor.events.map((event) => event.id)).toEqual(['evt-00']);
    expect(bySince.events.map((event) => event.id)).toEqual(
      byCursor.events.map((event) => event.id),
    );
  });

  it('pages list_recurring_cards inside the MCP cap and leaves the full REST schedule unpaged', async () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    const recurrence = {
      type: 'interval_after_completion' as const,
      every: 7,
      unit: 'days' as const,
      timezone: 'UTC',
    };
    const cards = [
      ...Array.from({ length: 12 }, (_, index) =>
        makeCard({
          id: `card-r-${String(index).padStart(2, '0')}`,
          title: `Recurring ${index}`,
          description: `detail ${'r'.repeat(12_000)}`,
          recurrence,
          due: new Date(Date.UTC(2026, 6, 1 + index)).toISOString(),
          dueHasTime: true,
        }),
      ),
      makeCard({
        id: 'card-r-huge',
        title: 'Huge recurring',
        description: 'h'.repeat(20_000),
        trelloUrl: `https://example.test/?q=${'u'.repeat(20_000)}`,
        recurrence,
        due: '2026-08-01T00:00:00.000Z',
        dueHasTime: true,
      }),
      makeCard({
        id: 'card-deferred',
        title: 'Snoozed',
        description: 'later',
        deferUntil: '2027-01-01T00:00:00.000Z',
      }),
      makeCard({
        id: 'card-follow',
        title: 'Blocked follow-up',
        description: 'waiting',
        status: 'blocked',
        followUpAt: '2026-07-01T00:00:00.000Z',
      }),
      makeCard({
        id: 'card-hidden',
        title: 'Hidden recurring',
        description: 'secret',
        recurrence,
        visibleToUserIds: ['user-sam'],
        assignedUserIds: ['user-sam'],
      }),
    ];
    const { db } = createFakeDb({ cards: store(cards) }, { unbounded: true });
    const deps = {
      db,
      householdTimezone: 'UTC',
      now: () => now,
    };
    const rest = await listRecurringCardsHandler(alex, { horizonDays: 60 }, deps);
    expect(rest.hasMore).toBeUndefined();
    expect(rest.maxLimit).toBe(50);
    expect(rest.counts).toEqual({
      recurring: 13,
      deferredCards: 1,
      followUpCards: 1,
      checkBackCards: 0,
    });
    expect(rest.totalCount).toBe(15);
    expect(rest.recurring[0]?.cadenceLabel).toBe('Every 7 days after completion');
    expect(rest.recurring.some((entry) => entry.card.id === 'card-hidden')).toBe(false);
    expect(Buffer.byteLength(JSON.stringify(rest), 'utf8')).toBeGreaterThan(
      DEFAULT_MCP_MAX_RESPONSE_BYTES,
    );

    const ids: string[] = [];
    let cursor: string | undefined;
    let sawTrimmed = false;
    let sawByteBudgetCap = false;
    for (let pageNumber = 0; pageNumber < 40; pageNumber += 1) {
      const page = await listRecurringCardsHandler(
        alex,
        { horizonDays: 60, limit: 50, ...(cursor !== undefined ? { cursor } : {}) },
        { ...deps, defaultLimit: 25, maxPageBytes: 15_000 },
      );
      const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      expect(bytes).toBeLessThanOrEqual(DEFAULT_MCP_MAX_RESPONSE_BYTES);
      expect(okToolResult(page).isError).not.toBe(true);
      expect(page.maxLimit).toBe(50);
      expect(page.limit).toBe(50);
      expect(page.pageByteBudget).toBe(15_000);
      expect(page.totalCount).toBe(15);
      expect(page.counts).toEqual(rest.counts);
      if (page.cappedBy === 'byte_budget') {
        sawByteBudgetCap = true;
      }
      const rowCount =
        page.recurring.length +
        page.deferredCards.length +
        page.followUpCards.length +
        page.checkBackCards.length;
      expect(page.returned).toBe(rowCount);
      expect(rowCount).toBeGreaterThan(0);
      const huge = page.recurring.find((entry) => entry.card.id === 'card-r-huge');
      if (huge !== undefined) {
        sawTrimmed = true;
        expect(huge.textTrimmed).toBe(true);
        expect(huge.card.description.length).toBeLessThan(20_000);
      }
      const deferred = page.deferredCards.find((card) => card.id === 'card-deferred');
      if (deferred !== undefined) {
        expect(deferred.textTrimmed).toBeUndefined();
      }
      ids.push(
        ...page.recurring.map((entry) => entry.card.id),
        ...page.deferredCards.map((card) => card.id),
        ...page.followUpCards.map((card) => card.id),
        ...page.checkBackCards.map((card) => card.id),
      );
      if (page.hasMore !== true) {
        expect(page.nextCursor).toBeNull();
        expect(page.cappedBy).toBeNull();
        break;
      }
      cursor = page.nextCursor ?? undefined;
      if (pageNumber === 39) {
        throw new Error('recurring paging did not finish');
      }
    }

    expect(ids).toEqual([
      ...Array.from({ length: 12 }, (_, index) => `card-r-${String(index).padStart(2, '0')}`),
      'card-r-huge',
      'card-deferred',
      'card-follow',
    ]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(sawTrimmed).toBe(true);
    expect(sawByteBudgetCap).toBe(true);

    const limitCapped = await listRecurringCardsHandler(alex, { horizonDays: 60, limit: 2 }, deps);
    expect(limitCapped.cappedBy).toBe('limit');
    expect(limitCapped.limit).toBe(2);
    expect(limitCapped.pageByteBudget).toBeNull();
  });

  it('reports maxLimit, pageByteBudget, cappedBy, and statusCounts on list_cards', async () => {
    const now = new Date('2026-06-01T00:00:00.000Z');
    const cards = [
      ...Array.from({ length: 30 }, (_, index) =>
        makeCard({
          id: `card-lc-${String(index).padStart(2, '0')}`,
          title: `Open card ${index} ${'t'.repeat(180)}`,
          status: index < 20 ? 'todo' : index < 25 ? 'doing' : 'blocked',
          updatedAt: new Date(Date.UTC(2026, 5, 1, 0, index)).toISOString(),
        }),
      ),
      makeCard({
        id: 'card-lc-done',
        title: 'Completed card',
        status: 'done',
        updatedAt: new Date(Date.UTC(2026, 5, 1, 1, 0)).toISOString(),
      }),
    ];
    const { db } = createFakeDb({ cards: store(cards) });
    const baseDeps = { db, householdTimezone: 'UTC', now: () => now };

    const byteCapped = await listCardsHandler(
      alex,
      { view: 'compact', limit: 100 },
      { ...baseDeps, defaultLimit: 25, maxPageBytes: 15_000 },
    );
    expect(byteCapped.maxLimit).toBe(200);
    expect(byteCapped.limit).toBe(100);
    expect(byteCapped.pageByteBudget).toBe(15_000);
    expect(byteCapped.hasMore).toBe(true);
    expect(byteCapped.cappedBy).toBe('byte_budget');
    expect(byteCapped.returned).toBeLessThan(31);
    expect(byteCapped.statusCounts).toEqual({ todo: 20, doing: 5, blocked: 5, done: 1 });
    expect(
      byteCapped.statusCounts.todo +
        byteCapped.statusCounts.doing +
        byteCapped.statusCounts.blocked +
        byteCapped.statusCounts.done,
    ).toBe(byteCapped.totalCount);

    const limitCapped = await listCardsHandler(
      alex,
      { view: 'compact', limit: 3 },
      { ...baseDeps, defaultLimit: 25, maxPageBytes: 15_000 },
    );
    expect(limitCapped.returned).toBe(3);
    expect(limitCapped.cappedBy).toBe('limit');

    const scanCapped = await listCardsHandler(
      alex,
      { view: 'compact' },
      { ...baseDeps, maxDocsScanned: 5 },
    );
    expect(scanCapped.hasMore).toBe(true);
    expect(scanCapped.cappedBy).toBe('scan_limit');
    expect(scanCapped.pageByteBudget).toBeNull();

    const unpaged = await listCardsHandler(alex, { view: 'compact' }, baseDeps);
    expect(unpaged.hasMore).toBe(false);
    expect(unpaged.cappedBy).toBeNull();
    expect(unpaged.maxLimit).toBe(200);
    expect(unpaged.pageByteBudget).toBeNull();
    expect(unpaged.statusCounts).toEqual({ todo: 20, doing: 5, blocked: 5, done: 1 });
  });
});
