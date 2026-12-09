import { describe, expect, it } from 'vitest';
import {
  CardSchema,
  EventSchema,
  HouseholdNoteSchema,
  type Card,
  type Event,
  type EventType,
  type HouseholdNote,
} from '@agent-kanban/shared';
import type { Firestore } from 'firebase-admin/firestore';
import { listEventsHandler } from '../handlers/events.js';
import { searchCardsHandler } from '../handlers/cards.js';
import { exportNotesHandler, listNotesHandler, searchNotesHandler } from '../handlers/notes.js';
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
    if (this.limitN === undefined) {
      throw new Error('unbounded query');
    }
    this.limits.push(this.limitN);
    let rows = this.docs.filter((doc) => this.filters.every((filter) => matches(doc, filter)));
    rows = [...rows].sort((left, right) => compareDocs(left, right, this.orders));
    if (this.cursor !== undefined) {
      const cursor = this.cursor;
      rows = rows.filter((doc) => compareDocs(doc, cursor, this.orders) > 0);
    }
    rows = rows.slice(0, this.limitN);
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

function createFakeDb(seed: Record<string, StoredDoc[]>): { db: Firestore; limits: number[] } {
  const limits: number[] = [];
  const db = {
    collection(name: string) {
      const docs = seed[name] ?? [];
      return {
        where(field: string, op: Filter['op'], value: unknown) {
          return new FakeQuery(docs, limits).where(field, op, value);
        },
        orderBy(field: string, dir: 'asc' | 'desc') {
          return new FakeQuery(docs, limits).orderBy(field, dir);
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
): Event {
  return EventSchema.parse({
    id,
    type,
    cardId: 'card-1',
    visibleToUserIds,
    actor: { actorType: 'human', actorId: 'user-alex' },
    note: null,
    payload: {},
    createdAt,
    deliveries: {},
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
});
