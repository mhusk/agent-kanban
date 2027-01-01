import { describe, expect, it } from 'vitest';
import {
  CardSchema,
  HouseholdNoteSchema,
  type Card,
  type HouseholdNote,
} from '@agent-kanban/shared';
import type { Firestore } from 'firebase-admin/firestore';
import {
  compareTodoCardsByEffectivePriority,
  createCardHandler,
  listCardsHandler,
  searchCardsHandler,
  updateCardHandler,
} from '../handlers/cards.js';
import {
  createNoteHandler,
  listNotesHandler,
  searchNotesHandler,
  updateNoteHandler,
} from '../handlers/notes.js';
import { workspaceSnapshotHandler, type SnapshotCardSummary } from '../handlers/priorities.js';
import { AppError } from '../lib/errors.js';
import {
  CARD_PUBLIC_STORED_FIELDS,
  COMPACT_LIST_CARD_FIELDS,
  COMPACT_SNAPSHOT_CARD_FIELDS,
  LIST_SCAN_NOTE_FIELDS,
  NOTE_PUBLIC_STORED_FIELDS,
  SEARCH_SCAN_CARD_FIELDS,
  SEARCH_SCAN_NOTE_FIELDS,
  SNAPSHOT_DONE_METADATA_FIELDS,
} from '../lib/visibility.js';
import { visibleEntityIds } from '../services/noteLinks.js';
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

const samUser = {
  id: 'user-sam',
  handle: 'sam',
  displayName: 'Sam Rivera',
  email: 'sam@example.test',
  role: 'member',
  workosUserId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const alexUser = {
  id: 'user-alex',
  handle: 'alex',
  displayName: 'Alex Rivera',
  email: 'alex@example.test',
  role: 'member',
  workosUserId: null,
  createdAt: '2026-01-01T00:00:00.000Z',
};

interface StoredDoc {
  id: string;
  data: Record<string, unknown>;
}

interface Filter {
  field: string;
  op: 'array-contains' | '==' | 'in';
  value: unknown;
}

interface Order {
  field: string;
  dir: 'asc' | 'desc';
}

interface SpyStats {
  selects: Array<{ collection: string; fields: string[] }>;
  filters: Array<{ collection: string; filter: Filter }>;
  orders: Array<{ collection: string; orders: Order[] }>;
  limits: Array<{ collection: string; limit: number | undefined }>;
  countQueries: Array<{ collection: string; filters: Filter[] }>;
  getAllCalls: Array<{ ids: string[]; fieldMask?: string[] }>;
  commentQueries: string[];
  usersCollectionReads: number;
  cardDocReads: number;
  maxConcurrentGets: number;
}

function projectFields(data: Record<string, unknown>, fields?: string[]): Record<string, unknown> {
  if (!fields) {
    return { ...data };
  }
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (field in data) {
      out[field] = data[field];
    }
  }
  return out;
}

function matchesFilter(doc: StoredDoc, filter: Filter): boolean {
  const value = doc.data[filter.field];
  switch (filter.op) {
    case 'array-contains':
      return Array.isArray(value) && value.includes(filter.value);
    case '==':
      return value === filter.value;
    case 'in':
      return Array.isArray(filter.value) && filter.value.includes(value);
    default: {
      const neverOp: never = filter.op;
      throw new Error(`Unsupported filter op: ${String(neverOp)}`);
    }
  }
}

function compareValues(left: unknown, right: unknown): number {
  if (left === right) {
    return 0;
  }
  if (left === null || left === undefined) {
    return -1;
  }
  if (right === null || right === undefined) {
    return 1;
  }
  if (typeof left === 'number' && typeof right === 'number') {
    return left - right;
  }
  const ls = String(left);
  const rs = String(right);
  return ls < rs ? -1 : ls > rs ? 1 : 0;
}

function compareDocs(left: StoredDoc, right: StoredDoc, orders: readonly Order[]): number {
  for (const order of orders) {
    const cmp = compareValues(left.data[order.field], right.data[order.field]);
    if (cmp !== 0) {
      return order.dir === 'asc' ? cmp : -cmp;
    }
  }
  if (left.id === right.id) {
    return 0;
  }
  const lastDir = orders[orders.length - 1]?.dir ?? 'asc';
  const asc = left.id < right.id ? -1 : 1;
  return lastDir === 'asc' ? asc : -asc;
}

function createSpyFirestore(seed: {
  cards?: StoredDoc[];
  notes?: StoredDoc[];
  users?: StoredDoc[];
  comments?: Record<string, StoredDoc[]>;
  onGetAll?: (ids: string[], seed: { cards: StoredDoc[]; notes: StoredDoc[] }) => void;
}): { db: Firestore; stats: SpyStats } {
  const cards = seed.cards ?? [];
  const notes = seed.notes ?? [];
  const users = seed.users ?? [alexUser, samUser].map((u) => ({ id: u.id, data: { ...u } }));
  const comments = seed.comments ?? {};
  const stats: SpyStats = {
    selects: [],
    filters: [],
    orders: [],
    limits: [],
    countQueries: [],
    getAllCalls: [],
    commentQueries: [],
    usersCollectionReads: 0,
    cardDocReads: 0,
    maxConcurrentGets: 0,
  };
  let inFlightGets = 0;

  const collections: Record<string, StoredDoc[]> = { cards, notes, users };

  class SpyQuery {
    private readonly filters: Filter[] = [];
    private readonly orders: Order[] = [];
    private selectedFields: string[] | undefined;
    private limitN: number | undefined;
    private cursor: StoredDoc | undefined;

    constructor(
      private readonly colName: string,
      private readonly docs: readonly StoredDoc[],
    ) {}

    where(field: string, op: Filter['op'], value: unknown): this {
      const filter = { field, op, value };
      this.filters.push(filter);
      stats.filters.push({ collection: this.colName, filter });
      return this;
    }

    orderBy(field: string, dir: 'asc' | 'desc' = 'asc'): this {
      this.orders.push({ field, dir });
      return this;
    }

    select(...fields: string[]): this {
      this.selectedFields = fields;
      stats.selects.push({ collection: this.colName, fields });
      return this;
    }

    limit(count: number): this {
      this.limitN = count;
      return this;
    }

    startAfter(snap: { id: string; data?: () => Record<string, unknown> | undefined }): this {
      this.cursor = { id: snap.id, data: snap.data?.() ?? {} };
      return this;
    }

    count() {
      const colName = this.colName;
      const filters = [...this.filters];
      const docs = this.docs;
      return {
        async get() {
          stats.countQueries.push({ collection: colName, filters });
          const matched = docs.filter((doc) => filters.every((f) => matchesFilter(doc, f)));
          return {
            data: () => ({ count: matched.length }),
          };
        },
      };
    }

    async get() {
      inFlightGets += 1;
      if (inFlightGets > stats.maxConcurrentGets) {
        stats.maxConcurrentGets = inFlightGets;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      try {
        if (this.colName === 'users') {
          stats.usersCollectionReads += 1;
        }
        stats.orders.push({ collection: this.colName, orders: [...this.orders] });
        stats.limits.push({ collection: this.colName, limit: this.limitN });
        let rows = this.docs.filter((doc) => this.filters.every((f) => matchesFilter(doc, f)));
        if (this.orders.length > 0) {
          rows = [...rows].sort((a, b) => compareDocs(a, b, this.orders));
        }
        if (this.cursor !== undefined) {
          const cursor = this.cursor;
          rows = rows.filter((doc) => compareDocs(doc, cursor, this.orders) > 0);
        }
        if (this.limitN !== undefined) {
          rows = rows.slice(0, this.limitN);
        }
        if (this.colName === 'cards') {
          stats.cardDocReads += rows.length;
        }
        return {
          size: rows.length,
          docs: rows.map((doc) => ({
            id: doc.id,
            data: () => projectFields(doc.data, this.selectedFields),
          })),
        };
      } finally {
        inFlightGets -= 1;
      }
    }
  }

  const db = {
    collection(name: string) {
      const docs = collections[name] ?? [];
      return {
        where: (field: string, op: Filter['op'], value: unknown) =>
          new SpyQuery(name, docs).where(field, op, value),
        orderBy: (field: string, dir: 'asc' | 'desc' = 'asc') =>
          new SpyQuery(name, docs).orderBy(field, dir),
        select: (...fields: string[]) => new SpyQuery(name, docs).select(...fields),
        get: () => new SpyQuery(name, docs).get(),
        doc(id: string) {
          return {
            collectionName: name,
            id,
            async get() {
              const found = docs.find((d) => d.id === id);
              return {
                id,
                exists: found !== undefined,
                data: () => (found ? { ...found.data } : undefined),
              };
            },
            collection(sub: string) {
              if (name === 'cards' && sub === 'comments') {
                return {
                  orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
                    stats.commentQueries.push(id);
                    return new SpyQuery(`cards/${id}/comments`, comments[id] ?? []).orderBy(
                      field,
                      dir,
                    );
                  },
                };
              }
              throw new Error(`Unexpected subcollection ${name}/${sub}`);
            },
          };
        },
      };
    },
    async getAll(...args: unknown[]) {
      const last = args[args.length - 1];
      let refs: Array<{ collectionName: string; id: string }>;
      let fieldMask: string[] | undefined;
      if (
        last &&
        typeof last === 'object' &&
        'fieldMask' in last &&
        Array.isArray((last as { fieldMask?: unknown }).fieldMask)
      ) {
        fieldMask = (last as { fieldMask: string[] }).fieldMask;
        refs = args.slice(0, -1) as Array<{ collectionName: string; id: string }>;
      } else {
        refs = args as Array<{ collectionName: string; id: string }>;
      }
      const ids = refs.map((ref) => `${ref.collectionName}/${ref.id}`);
      stats.getAllCalls.push({ ids, fieldMask });
      stats.cardDocReads += refs.filter((ref) => ref.collectionName === 'cards').length;
      if (seed.onGetAll) {
        seed.onGetAll(ids, { cards, notes });
      }
      return refs.map((ref) => {
        const docs = collections[ref.collectionName] ?? [];
        const found = docs.find((d) => d.id === ref.id);
        return {
          id: ref.id,
          exists: found !== undefined,
          data: () => (found ? projectFields(found.data, fieldMask) : undefined),
        };
      });
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        async get(ref: { collectionName: string; id: string }) {
          const docs = collections[ref.collectionName] ?? [];
          const found = docs.find((d) => d.id === ref.id);
          return {
            id: ref.id,
            exists: found !== undefined,
            data: () => (found ? { ...found.data } : undefined),
          };
        },
        set(ref: { collectionName: string; id: string }, data: Record<string, unknown>) {
          if (!collections[ref.collectionName]) {
            collections[ref.collectionName] = [];
          }
          const docs = collections[ref.collectionName]!;
          const idx = docs.findIndex((d) => d.id === ref.id);
          const stored = { id: ref.id, data: { ...data } };
          if (idx >= 0) {
            docs[idx] = stored;
          } else {
            docs.push(stored);
          }
        },
      };
      return fn(tx);
    },
  };

  return { db: db as unknown as Firestore, stats };
}

function makeCardDoc(overrides: Partial<Card> & { id: string }): StoredDoc {
  const card = CardSchema.parse({
    title: `Card ${overrides.id}`,
    description: 'Detailed card description',
    status: 'todo',
    tags: ['home'],
    assignedUserIds: ['user-alex'],
    awareUserIds: [],
    visibleToUserIds: ['user-alex'],
    priorityScore: 50,
    priorityReason: 'Test',
    due: null,
    dueFirm: false,
    dueHasTime: false,
    recurrence: null,
    links: [],
    checklists: [],
    commentCount: 0,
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
  return { id: card.id, data: { ...card } };
}

function makeNoteDoc(overrides: Partial<HouseholdNote> & { id: string }): StoredDoc {
  const note = HouseholdNoteSchema.parse({
    title: `Note ${overrides.id}`,
    body: 'Body text',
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
    searchTokens: ['body'],
    ...overrides,
  });
  return { id: note.id, data: { ...note } };
}

describe('MCP read latency optimizations', () => {
  it('skips note visibility and comment reads and projects fields in compact workspace snapshots', async () => {
    const cards = Array.from({ length: 5 }, (_, i) =>
      makeCardDoc({
        id: `card-${i}`,
        priorityScore: 90 - i * 10,
        linkedNoteIds: [`note-${i}`],
        commentCount: 2,
        updatedAt: `2026-05-0${i + 1}T12:00:00.000Z`,
      }),
    );
    const notes = Array.from({ length: 5 }, (_, i) => makeNoteDoc({ id: `note-${i}` }));
    const { db, stats } = createSpyFirestore({ cards, notes });

    const snapshot = await workspaceSnapshotHandler(alex, {
      db,
      householdTimezone: 'America/New_York',
      now: () => new Date('2026-05-10T16:00:00.000Z'),
      query: { view: 'compact', limit: 2 },
    });

    expect(snapshot.compact).toBe(true);
    expect(snapshot.cards).toHaveLength(2);
    expect(snapshot.totalOpenCount).toBe(5);
    expect(snapshot.hasMore).toBe(true);
    expect(snapshot.cards.map((c) => c.id)).toEqual(['card-0', 'card-1']);
    expect(stats.selects).toEqual([
      { collection: 'cards', fields: [...COMPACT_SNAPSHOT_CARD_FIELDS] },
      { collection: 'cards', fields: [...SNAPSHOT_DONE_METADATA_FIELDS] },
    ]);
    expect(COMPACT_SNAPSHOT_CARD_FIELDS).toContain('checklists');
    expect(COMPACT_SNAPSHOT_CARD_FIELDS).toContain('links');
    expect(COMPACT_SNAPSHOT_CARD_FIELDS).not.toContain('description');
    expect(COMPACT_SNAPSHOT_CARD_FIELDS).not.toContain('searchTokens');
    expect(stats.countQueries).toEqual([]);
    expect(stats.getAllCalls).toEqual([]);
    expect(stats.cardDocReads).toBe(5);
    expect(stats.maxConcurrentGets).toBeGreaterThanOrEqual(3);
    expect(stats.commentQueries).toEqual([]);
  });

  it('skips comment reads only for explicit commentCount === 0 and slices before full snapshot fan-out', async () => {
    const legacyCard = makeCardDoc({
      id: 'card-legacy',
      priorityScore: 80,
      linkedNoteIds: ['note-legacy'],
    });
    delete legacyCard.data.commentCount;

    const cards = [
      makeCardDoc({
        id: 'card-zero',
        priorityScore: 95,
        commentCount: 0,
        linkedNoteIds: ['note-zero'],
      }),
      makeCardDoc({
        id: 'card-with-comment',
        priorityScore: 90,
        commentCount: 1,
        linkedNoteIds: ['note-comment'],
      }),
      legacyCard,
      makeCardDoc({
        id: 'card-page2',
        priorityScore: 10,
        commentCount: 3,
        linkedNoteIds: ['note-page2'],
      }),
    ];
    const notes = [
      makeNoteDoc({ id: 'note-zero' }),
      makeNoteDoc({ id: 'note-comment' }),
      makeNoteDoc({ id: 'note-legacy' }),
      makeNoteDoc({ id: 'note-page2' }),
    ];
    const comments = {
      'card-with-comment': [
        {
          id: 'cmt-1',
          data: {
            cardId: 'card-with-comment',
            actorType: 'human',
            actorId: 'user-alex',
            agentName: null,
            platform: null,
            text: 'Latest note',
            mentions: [],
            mentionedAgentConnectionIds: [],
            createdAt: '2026-05-05T12:00:00.000Z',
          },
        },
      ],
    };
    const { db, stats } = createSpyFirestore({ cards, notes, comments });

    const snapshot = await workspaceSnapshotHandler(alex, {
      db,
      householdTimezone: 'America/New_York',
      now: () => new Date('2026-05-10T16:00:00.000Z'),
      query: { view: 'full', limit: 3 },
    });

    expect(stats.selects).toEqual([
      { collection: 'cards', fields: [...CARD_PUBLIC_STORED_FIELDS] },
      { collection: 'cards', fields: [...SNAPSHOT_DONE_METADATA_FIELDS] },
    ]);
    expect(CARD_PUBLIC_STORED_FIELDS).not.toContain('searchTokens');
    expect(stats.countQueries).toEqual([]);
    // card-zero skipped, card-page2 outside page window skipped, legacy card still checked!
    expect(stats.commentQueries).toEqual(['card-with-comment', 'card-legacy']);
    expect(stats.getAllCalls).toEqual([
      {
        ids: ['notes/note-zero', 'notes/note-comment', 'notes/note-legacy'],
        fieldMask: ['visibleToUserIds'],
      },
    ]);
    expect(stats.cardDocReads).toBe(4);
    expect(stats.maxConcurrentGets).toBeGreaterThanOrEqual(3);
    const withComment = snapshot.cards.find((c) => c.id === 'card-with-comment');
    expect(
      withComment && 'latestComment' in withComment ? withComment.latestComment?.text : null,
    ).toBe('Latest note');
  });

  it('pushes status filters, projects fields, reads users once, and slices before full presentation in list_cards', async () => {
    const cards = [
      makeCardDoc({
        id: 'c1',
        status: 'todo',
        awareUserIds: ['user-sam'],
        linkedNoteIds: ['n1'],
        priorityScore: 90,
      }),
      makeCardDoc({
        id: 'c2',
        status: 'doing',
        awareUserIds: ['user-sam'],
        linkedNoteIds: ['n2'],
        priorityScore: 80,
      }),
      makeCardDoc({
        id: 'c3',
        status: 'blocked',
        awareUserIds: ['user-sam'],
        linkedNoteIds: ['n3'],
      }),
    ];
    const notes = [makeNoteDoc({ id: 'n1' }), makeNoteDoc({ id: 'n2' }), makeNoteDoc({ id: 'n3' })];

    const single = createSpyFirestore({ cards, notes });
    await listCardsHandler(
      alex,
      { status: 'todo', view: 'compact', assignedTo: 'alex', awareOf: 'sam' },
      { db: single.db },
    );
    expect(single.stats.filters.map((f) => f.filter)).toContainEqual({
      field: 'status',
      op: '==',
      value: 'todo',
    });
    expect(single.stats.selects).toEqual([
      { collection: 'cards', fields: [...COMPACT_LIST_CARD_FIELDS] },
    ]);
    expect(single.stats.usersCollectionReads).toBe(1);
    expect(single.stats.getAllCalls).toEqual([]);

    const multi = createSpyFirestore({ cards, notes });
    const fullPage = await listCardsHandler(
      alex,
      { status: 'todo,doing', view: 'full', limit: 1, sort: 'priority' },
      { db: multi.db },
    );
    expect(multi.stats.filters.map((f) => f.filter)).toContainEqual({
      field: 'status',
      op: 'in',
      value: ['todo', 'doing'],
    });
    expect(multi.stats.selects).toEqual([
      { collection: 'cards', fields: [...CARD_PUBLIC_STORED_FIELDS] },
    ]);
    expect(fullPage.cards.map((c) => c.id)).toEqual(['c1']);
    expect(multi.stats.getAllCalls).toEqual([
      {
        ids: ['notes/n1'],
        fieldMask: ['visibleToUserIds'],
      },
    ]);
    expect(multi.stats.cardDocReads).toBe(2);

    const allStatuses = createSpyFirestore({ cards, notes });
    await listCardsHandler(
      alex,
      { status: 'todo,doing,blocked,done', view: 'compact' },
      { db: allStatuses.db },
    );
    expect(allStatuses.stats.filters.some((f) => f.filter.field === 'status')).toBe(false);
  });

  it('uses two-phase field-masked search_cards scans, skips parsing non-matches, and enforces phase-2 visibility', async () => {
    const cards: StoredDoc[] = [
      // Non-matching doc intentionally missing required CardSchema fields; phase 1 must not parse it.
      {
        id: 'card-nonmatch',
        data: {
          visibleToUserIds: ['user-alex'],
          archived: false,
          updatedAt: '2026-06-05T00:00:00.000Z',
          searchTokens: ['unrelated'],
        },
      },
      makeCardDoc({
        id: 'card-hit-1',
        updatedAt: '2026-06-04T00:00:00.000Z',
        linkedNoteIds: ['note-hit'],
        searchTokens: ['furnace', 'filter'],
      }),
      makeCardDoc({
        id: 'card-revoked',
        updatedAt: '2026-06-03T00:00:00.000Z',
        searchTokens: ['furnace', 'filter'],
      }),
      makeCardDoc({
        id: 'card-hit-2',
        updatedAt: '2026-06-02T00:00:00.000Z',
        searchTokens: ['furnace', 'filter'],
      }),
    ];
    const notes = [makeNoteDoc({ id: 'note-hit' })];

    // Simulate visibility revocation between phase 1 and phase 2.
    const { db, stats } = createSpyFirestore({
      cards,
      notes,
      onGetAll: (ids, store) => {
        if (ids.includes('cards/card-revoked')) {
          const target = store.cards.find((c) => c.id === 'card-revoked');
          if (target) {
            target.data = { ...target.data, visibleToUserIds: ['user-sam'] };
          }
        }
      },
    });

    const result = await searchCardsHandler(
      alex,
      { q: 'furnace filter' },
      { db, defaultLimit: 2, maxPageBytes: 15_000 },
    );

    expect(stats.selects).toEqual([{ collection: 'cards', fields: [...SEARCH_SCAN_CARD_FIELDS] }]);
    expect(result.cards.map((c) => c.id)).toEqual(['card-hit-1']);
    expect(result.hasMore).toBe(true);
    expect(stats.getAllCalls).toContainEqual({
      ids: ['cards/card-hit-1', 'cards/card-revoked'],
      fieldMask: [...CARD_PUBLIC_STORED_FIELDS],
    });
    expect(stats.getAllCalls).toContainEqual({
      ids: ['notes/note-hit'],
      fieldMask: ['visibleToUserIds'],
    });

    // Zero matches should skip phase 2 getAll completely.
    const empty = createSpyFirestore({ cards, notes });
    const emptyRes = await searchCardsHandler(
      alex,
      { q: 'nonexistenttoken' },
      { db: empty.db, defaultLimit: 25, maxPageBytes: 15_000 },
    );
    expect(emptyRes.cards).toEqual([]);
    expect(empty.stats.getAllCalls).toEqual([]);
  });

  it('batches visibleEntityIds over 100 docs with visibleToUserIds fieldMask', async () => {
    const notes = Array.from({ length: 120 }, (_, i) =>
      makeNoteDoc({
        id: `note-${i}`,
        visibleToUserIds: i % 2 === 0 ? ['user-alex'] : ['user-sam'],
      }),
    );
    const { db, stats } = createSpyFirestore({ notes });

    const visible = await visibleEntityIds(
      db,
      'user-alex',
      'notes',
      notes.map((n) => n.id),
    );
    expect(visible.size).toBe(60);
    expect(stats.getAllCalls).toHaveLength(2);
    expect(stats.getAllCalls[0]?.ids).toHaveLength(100);
    expect(stats.getAllCalls[1]?.ids).toHaveLength(20);
    expect(stats.getAllCalls.every((c) => c.fieldMask?.join(',') === 'visibleToUserIds')).toBe(
      true,
    );
  });

  it('matches uncached To-Do sorting order with memoized comparator', () => {
    const now = new Date('2026-12-21T16:00:00.000Z');
    const tz = 'America/New_York';
    const cards = Array.from({ length: 120 }, (_, i) =>
      CardSchema.parse({
        ...makeCardDoc({
          id: `card-${i}`,
          priorityScore: (i * 7) % 100,
          due: `2026-12-${String(15 + (i % 15)).padStart(2, '0')}`,
          dueFirm: i % 3 === 0,
          pinned: i < 3,
        }).data,
        id: `card-${i}`,
      }),
    );
    const sorted = [...cards].sort(compareTodoCardsByEffectivePriority(now, tz));
    expect(sorted).toHaveLength(120);
    expect(sorted.slice(0, 3).every((c) => c.pinned)).toBe(true);
  });

  it('uses .orderBy() and .limit() on updated list_cards scans and resumes across bounded windows', async () => {
    const cards = Array.from({ length: 5 }, (_, i) =>
      makeCardDoc({
        id: `upd-${i}`,
        status: i % 2 === 0 ? 'todo' : 'done',
        updatedAt: `2026-05-0${i + 1}T12:00:00.000Z`,
        createdAt: `2026-05-0${i + 1}T12:00:00.000Z`,
      }),
    );
    const { db, stats } = createSpyFirestore({ cards });

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 6; pageIndex += 1) {
      const page = await listCardsHandler(
        alex,
        { view: 'compact', limit: 2, ...(cursor ? { cursor } : {}) },
        { db, maxDocsScanned: 2 },
      );
      seen.push(...page.cards.map((c) => c.id));
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(page.nextCursor).toEqual(expect.any(String));
      cursor = page.nextCursor ?? undefined;
    }

    expect(seen).toEqual(['upd-4', 'upd-3', 'upd-2', 'upd-1', 'upd-0']);
    const cardOrders = stats.orders.filter((o) => o.collection === 'cards');
    const cardLimits = stats.limits.filter((l) => l.collection === 'cards');
    expect(cardOrders.length).toBeGreaterThanOrEqual(3);
    for (const orderEntry of cardOrders) {
      expect(orderEntry.orders).toEqual([{ field: 'updatedAt', dir: 'desc' }]);
    }
    for (const limitEntry of cardLimits) {
      expect(limitEntry.limit).toBe(3);
    }
  });

  it('uses indexed priority scan with .orderBy() and .limit() while preserving pinned-first and time-escalated order', async () => {
    const now = new Date('2026-05-10T16:00:00.000Z');
    const cards = [
      makeCardDoc({
        id: 'pinned-low',
        status: 'todo',
        pinned: true,
        priorityScore: 10,
      }),
      makeCardDoc({
        id: 'escalated-overdue',
        status: 'todo',
        priorityScore: 55,
        due: '2026-05-08',
        dueFirm: true,
      }),
      makeCardDoc({
        id: 'high-unpinned',
        status: 'todo',
        priorityScore: 70,
      }),
    ];
    const { db, stats } = createSpyFirestore({ cards });

    const result = await listCardsHandler(
      alex,
      { status: 'todo', view: 'compact' },
      { db, now: () => now, householdTimezone: 'America/New_York' },
    );

    expect(result.cards.map((c) => c.id)).toEqual([
      'pinned-low',
      'escalated-overdue',
      'high-unpinned',
    ]);
    const cardOrders = stats.orders.filter((o) => o.collection === 'cards');
    const cardLimits = stats.limits.filter((l) => l.collection === 'cards');
    expect(cardOrders).toEqual([
      {
        collection: 'cards',
        orders: [
          { field: 'priorityScore', dir: 'desc' },
          { field: 'due', dir: 'asc' },
          { field: 'createdAt', dir: 'asc' },
        ],
      },
    ]);
    expect(cardLimits).toEqual([{ collection: 'cards', limit: 201 }]);
  });

  it('uses single-phase CARD_PUBLIC_STORED_FIELDS projection without db.getAll() card hydration in paginated full list_cards', async () => {
    const cards = [
      makeCardDoc({
        id: 'page-1',
        updatedAt: '2026-05-05T12:00:00.000Z',
        description: 'Full description 1',
        linkedNoteIds: ['note-1', 'note-private'],
      }),
      makeCardDoc({
        id: 'page-2',
        updatedAt: '2026-05-04T12:00:00.000Z',
        description: 'Full description 2',
      }),
      makeCardDoc({
        id: 'offpage-3',
        updatedAt: '2026-05-03T12:00:00.000Z',
        description: 'Off-page card',
        linkedNoteIds: ['note-3'],
      }),
    ];
    const notes = [
      makeNoteDoc({ id: 'note-1', visibleToUserIds: ['user-alex'] }),
      makeNoteDoc({ id: 'note-private', visibleToUserIds: ['user-sam'] }),
      makeNoteDoc({ id: 'note-3', visibleToUserIds: ['user-alex'] }),
    ];
    const { db, stats } = createSpyFirestore({ cards, notes });

    const result = await listCardsHandler(alex, { view: 'full', limit: 2 }, { db });

    expect(stats.selects).toEqual([
      { collection: 'cards', fields: [...CARD_PUBLIC_STORED_FIELDS] },
    ]);
    expect(stats.selects[0]?.fields).not.toContain('searchTokens');
    expect(stats.getAllCalls).toEqual([
      {
        ids: ['notes/note-1', 'notes/note-private'],
        fieldMask: ['visibleToUserIds'],
      },
    ]);
    expect(stats.cardDocReads).toBe(3);
    expect(result.cards.map((c) => c.id)).toEqual(['page-1', 'page-2']);
    expect('linkedNoteIds' in result.cards[0]! ? result.cards[0].linkedNoteIds : []).toEqual([
      'note-1',
    ]);
    expect(result.hasMore).toBe(true);
  });

  it('runs open, users, and done metadata queries concurrently in single-phase compact snapshot without count() or db.getAll()', async () => {
    const cards = [
      makeCardDoc({
        id: 'open-1',
        status: 'todo',
        priorityScore: 95,
        tags: ['home'],
        links: [{ id: 'l1', url: 'https://example.test/1', label: 'Link 1' }],
        checklists: [
          {
            id: 'chk-1',
            title: 'Checklist',
            items: [
              { id: 'i1', text: 'One', checked: true, declined: false, due: null },
              { id: 'i2', text: 'Two', checked: false, declined: false, due: null },
            ],
          },
        ],
      }),
      makeCardDoc({
        id: 'open-2',
        status: 'todo',
        priorityScore: 90,
        tags: ['home'],
      }),
      makeCardDoc({
        id: 'open-offpage',
        status: 'doing',
        priorityScore: 50,
        tags: ['work'],
        links: [{ id: 'l2', url: 'https://example.test/2', label: 'Offpage Link' }],
      }),
      makeCardDoc({
        id: 'done-1',
        status: 'done',
        description: 'Huge done description that must never be selected',
        tags: ['done-only-tag'],
        recurrence: { type: 'interval_after_completion', every: 7, unit: 'days' },
        links: [{ id: 'l3', url: 'https://example.test/3', label: 'Done Link' }],
      }),
      makeCardDoc({
        id: 'done-deferred',
        status: 'done',
        deferUntil: '2026-06-01T00:00:00.000Z',
        tags: ['done-only-tag'],
      }),
    ];

    const { db, stats } = createSpyFirestore({ cards });

    const snapshot = await workspaceSnapshotHandler(alex, {
      db,
      householdTimezone: 'America/New_York',
      now: () => new Date('2026-05-10T16:00:00.000Z'),
      query: { view: 'compact', limit: 2 },
    });

    expect(snapshot.counts.done).toBe(1);
    expect(snapshot.counts.recurring).toBe(1);
    expect(snapshot.tags).toContainEqual({ tag: 'done-only-tag', openCount: 0 });
    expect(snapshot.cards.map((c) => c.id)).toEqual(['open-1', 'open-2']);
    expect(snapshot.cards[0]?.checklistCounts).toEqual({ checked: 1, total: 2 });
    expect(snapshot.cards[0]?.linkCount).toBe(1);

    // Open query uses status in ['todo', 'doing', 'blocked'] and done metadata runs concurrently in Phase 1.
    expect(stats.filters.map((f) => f.filter)).toContainEqual({
      field: 'status',
      op: 'in',
      value: ['todo', 'doing', 'blocked'],
    });
    expect(stats.countQueries).toEqual([]);
    expect(stats.getAllCalls).toEqual([]);
    expect(stats.cardDocReads).toBe(5);
    expect(stats.maxConcurrentGets).toBeGreaterThanOrEqual(3);
    expect(stats.selects).toEqual([
      { collection: 'cards', fields: [...COMPACT_SNAPSHOT_CARD_FIELDS] },
      { collection: 'cards', fields: [...SNAPSHOT_DONE_METADATA_FIELDS] },
    ]);
    for (const sel of stats.selects) {
      expect(sel.fields).not.toContain('description');
      expect(sel.fields).not.toContain('searchTokens');
    }
  });

  it('bills O + D card reads on unpaginated REST workspace snapshot without db.getAll() card hydration or count()', async () => {
    const cards = [
      makeCardDoc({
        id: 'open-1',
        status: 'todo',
        priorityScore: 90,
        tags: ['home'],
        commentCount: 1,
        linkedNoteIds: ['note-visible', 'note-hidden'],
        links: [{ id: 'l1', url: 'https://example.test/1', label: 'Link 1' }],
        checklists: [
          {
            id: 'chk-1',
            title: 'Tasks',
            items: [
              { id: 'i1', text: 'Done item', checked: true, declined: false, due: null },
              { id: 'i2', text: 'Pending item', checked: false, declined: false, due: null },
            ],
          },
        ],
      }),
      makeCardDoc({
        id: 'open-2',
        status: 'doing',
        priorityScore: 70,
        tags: ['work'],
        commentCount: 0,
      }),
      makeCardDoc({
        id: 'done-1',
        status: 'done',
        tags: ['archived-tag'],
        recurrence: { type: 'interval_after_completion', every: 14, unit: 'days' },
      }),
    ];
    const notes = [
      makeNoteDoc({ id: 'note-visible', visibleToUserIds: ['user-alex'] }),
      makeNoteDoc({ id: 'note-hidden', visibleToUserIds: ['user-sam'] }),
    ];
    const comments = {
      'open-1': [
        {
          id: 'cmt-1',
          data: {
            cardId: 'open-1',
            actorType: 'human',
            actorId: 'user-alex',
            agentName: null,
            platform: null,
            text: 'Checked in',
            mentions: [],
            mentionedAgentConnectionIds: [],
            createdAt: '2026-05-09T12:00:00.000Z',
          },
        },
      ],
    };

    const { db, stats } = createSpyFirestore({ cards, notes, comments });

    const snapshot = await workspaceSnapshotHandler(alex, {
      db,
      householdTimezone: 'America/New_York',
      now: () => new Date('2026-05-10T16:00:00.000Z'),
      query: {},
    });

    expect(snapshot.compact).toBe(false);
    expect(snapshot.limit).toBeNull();
    expect(snapshot.cards.map((c) => c.id)).toEqual(['open-1', 'open-2']);
    expect(snapshot.counts.open).toBe(2);
    expect(snapshot.counts.done).toBe(1);
    expect(snapshot.counts.recurring).toBe(1);
    expect(snapshot.tags).toContainEqual({ tag: 'archived-tag', openCount: 0 });

    const firstCard = snapshot.cards[0] as SnapshotCardSummary | undefined;
    expect(firstCard?.checklistCounts).toEqual({ checked: 1, total: 2 });
    expect(firstCard?.linkCount).toBe(1);
    expect(firstCard?.latestComment?.text).toBe('Checked in');
    expect(firstCard?.linkedNoteIds).toEqual(['note-visible']);

    expect(stats.countQueries).toEqual([]);
    expect(stats.getAllCalls).toEqual([
      {
        ids: ['notes/note-visible', 'notes/note-hidden'],
        fieldMask: ['visibleToUserIds'],
      },
    ]);
    // 2 open cards + 1 done card = 3 card doc reads (not 2*O + D + 1 = 6)
    expect(stats.cardDocReads).toBe(3);
    expect(stats.maxConcurrentGets).toBeGreaterThanOrEqual(3);
    expect(stats.commentQueries).toEqual(['open-1']);
  });

  it('uses single-phase NOTE_PUBLIC_STORED_FIELDS when list_notes is unpaginated and two-phase LIST_SCAN_NOTE_FIELDS when paginated', async () => {
    const notes: StoredDoc[] = [
      // Non-matching doc intentionally missing required HouseholdNoteSchema fields; phase 1 must not parse it.
      {
        id: 'note-nonmatch',
        data: {
          visibleToUserIds: ['user-alex'],
          archived: false,
          tags: ['other'],
          assignedUserIds: ['user-alex'],
          awareUserIds: [],
          updatedAt: '2026-06-05T00:00:00.000Z',
          linkedNoteIds: ['ln-nonmatch'],
          linkedCardIds: ['lc-nonmatch'],
        },
      },
      makeNoteDoc({
        id: 'note-1',
        tags: ['index'],
        body: 'First index note body',
        updatedAt: '2026-06-04T00:00:00.000Z',
        linkedNoteIds: ['ln-visible', 'ln-hidden'],
        linkedCardIds: ['lc-visible', 'lc-hidden'],
      }),
      makeNoteDoc({
        id: 'note-2',
        tags: ['index'],
        body: 'Second index note body',
        updatedAt: '2026-06-03T00:00:00.000Z',
        linkedNoteIds: ['ln-page2'],
        linkedCardIds: ['lc-page2'],
      }),
      makeNoteDoc({ id: 'ln-visible', visibleToUserIds: ['user-alex'], tags: ['ref'] }),
      makeNoteDoc({ id: 'ln-hidden', visibleToUserIds: ['user-sam'], tags: ['ref'] }),
      makeNoteDoc({ id: 'ln-page2', visibleToUserIds: ['user-alex'], tags: ['ref'] }),
    ];
    const cards: StoredDoc[] = [
      makeCardDoc({ id: 'lc-visible', visibleToUserIds: ['user-alex'] }),
      makeCardDoc({ id: 'lc-hidden', visibleToUserIds: ['user-sam'] }),
      makeCardDoc({ id: 'lc-page2', visibleToUserIds: ['user-alex'] }),
    ];

    // Unpaginated REST list: single-phase NOTE_PUBLIC_STORED_FIELDS, no note hydration getAll.
    const unpaginated = createSpyFirestore({ cards, notes });
    const restResult = await listNotesHandler(alex, { tag: 'index' }, { db: unpaginated.db });
    expect(restResult.notes.map((n) => n.id)).toEqual(['note-1', 'note-2']);
    expect(restResult.hasMore).toBe(false);
    expect(unpaginated.stats.selects).toEqual([
      { collection: 'notes', fields: [...NOTE_PUBLIC_STORED_FIELDS] },
    ]);
    expect(NOTE_PUBLIC_STORED_FIELDS).not.toContain('searchTokens');
    expect(unpaginated.stats.getAllCalls).toEqual([
      {
        ids: ['notes/ln-visible', 'notes/ln-hidden', 'notes/ln-page2'],
        fieldMask: ['visibleToUserIds'],
      },
      {
        ids: ['cards/lc-visible', 'cards/lc-hidden', 'cards/lc-page2'],
        fieldMask: ['visibleToUserIds'],
      },
    ]);

    // Paginated list: two-phase LIST_SCAN_NOTE_FIELDS + candidate-only hydration and link visibility.
    const paginated = createSpyFirestore({ cards, notes });
    const mcpResult = await listNotesHandler(
      alex,
      { tag: 'index' },
      { db: paginated.db, defaultView: 'compact', defaultLimit: 1, maxPageBytes: 15_000 },
    );
    expect(paginated.stats.selects).toEqual([
      { collection: 'notes', fields: [...LIST_SCAN_NOTE_FIELDS] },
    ]);
    expect(LIST_SCAN_NOTE_FIELDS).not.toContain('body');
    expect(LIST_SCAN_NOTE_FIELDS).not.toContain('searchTokens');
    expect(mcpResult.notes).toHaveLength(1);
    expect(mcpResult.notes[0]).toMatchObject({
      id: 'note-1',
      linkedNoteCount: 1,
      linkedCardCount: 1,
      excerpt: 'First index note body',
    });
    expect(mcpResult.hasMore).toBe(true);
    expect(mcpResult.totalCount).toBe(2);
    expect(paginated.stats.getAllCalls).toContainEqual({
      ids: ['notes/note-1'],
      fieldMask: [...NOTE_PUBLIC_STORED_FIELDS],
    });
    expect(paginated.stats.getAllCalls).toContainEqual({
      ids: ['notes/ln-visible', 'notes/ln-hidden'],
      fieldMask: ['visibleToUserIds'],
    });
    expect(paginated.stats.getAllCalls).toContainEqual({
      ids: ['cards/lc-visible', 'cards/lc-hidden'],
      fieldMask: ['visibleToUserIds'],
    });

    // Zero matches should skip phase 2 getAll completely.
    const empty = createSpyFirestore({ cards, notes });
    const emptyRes = await listNotesHandler(
      alex,
      { tag: 'nonexistent-tag' },
      { db: empty.db, defaultView: 'compact', defaultLimit: 25, maxPageBytes: 15_000 },
    );
    expect(emptyRes.notes).toEqual([]);
    expect(emptyRes.totalCount).toBe(0);
    expect(empty.stats.getAllCalls).toEqual([]);
  });

  it('uses two-phase field-masked search_notes scans, skips parsing non-matches, enforces phase-2 visibility, and resolves concurrent link additions', async () => {
    const notes: StoredDoc[] = [
      // Non-matching doc intentionally missing required HouseholdNoteSchema fields; phase 1 must not parse it.
      {
        id: 'note-nonmatch',
        data: {
          visibleToUserIds: ['user-alex'],
          archived: false,
          updatedAt: '2026-06-05T00:00:00.000Z',
          searchTokens: ['unrelated'],
          linkedNoteIds: ['ln-nonmatch'],
          linkedCardIds: ['lc-nonmatch'],
        },
      },
      makeNoteDoc({
        id: 'note-hit-1',
        body: 'Replace furnace filter quarterly',
        updatedAt: '2026-06-04T00:00:00.000Z',
        linkedNoteIds: ['ln-1'],
        linkedCardIds: ['lc-1'],
        searchTokens: ['furnace', 'filter'],
      }),
      makeNoteDoc({
        id: 'note-revoked',
        body: 'Furnace filter invoice',
        updatedAt: '2026-06-03T00:00:00.000Z',
        searchTokens: ['furnace', 'filter'],
      }),
      makeNoteDoc({
        id: 'note-hit-2',
        body: 'Backup furnace filter sizes',
        updatedAt: '2026-06-02T00:00:00.000Z',
        linkedNoteIds: ['ln-offpage'],
        linkedCardIds: ['lc-offpage'],
        searchTokens: ['furnace', 'filter'],
      }),
      makeNoteDoc({ id: 'ln-1', visibleToUserIds: ['user-alex'], searchTokens: ['ref'] }),
      makeNoteDoc({ id: 'ln-added', visibleToUserIds: ['user-alex'], searchTokens: ['ref'] }),
      makeNoteDoc({ id: 'ln-offpage', visibleToUserIds: ['user-alex'], searchTokens: ['ref'] }),
    ];
    const cards: StoredDoc[] = [
      makeCardDoc({ id: 'lc-1', visibleToUserIds: ['user-alex'] }),
      makeCardDoc({ id: 'lc-added', visibleToUserIds: ['user-alex'] }),
      makeCardDoc({ id: 'lc-hidden-added', visibleToUserIds: ['user-sam'] }),
      makeCardDoc({ id: 'lc-offpage', visibleToUserIds: ['user-alex'] }),
    ];

    // Simulate concurrent visibility revocation and link addition between phase 1 and phase 2.
    const { db, stats } = createSpyFirestore({
      cards,
      notes,
      onGetAll: (ids, store) => {
        if (ids.includes('notes/note-revoked')) {
          const revoked = store.notes.find((n) => n.id === 'note-revoked');
          if (revoked) {
            revoked.data = { ...revoked.data, visibleToUserIds: ['user-sam'] };
          }
        }
        if (ids.includes('notes/note-hit-1')) {
          const hit1 = store.notes.find((n) => n.id === 'note-hit-1');
          if (hit1) {
            hit1.data = {
              ...hit1.data,
              linkedNoteIds: ['ln-1', 'ln-added'],
              linkedCardIds: ['lc-1', 'lc-added', 'lc-hidden-added'],
            };
          }
        }
      },
    });

    const result = await searchNotesHandler(
      alex,
      { q: 'furnace filter' },
      { db, defaultLimit: 2, maxPageBytes: 15_000 },
    );

    expect(stats.selects).toEqual([{ collection: 'notes', fields: [...SEARCH_SCAN_NOTE_FIELDS] }]);
    expect(SEARCH_SCAN_NOTE_FIELDS).not.toContain('body');
    expect(result.notes.map((n) => n.id)).toEqual(['note-hit-1']);
    expect(result.notes[0]).toMatchObject({
      id: 'note-hit-1',
      linkedNoteCount: 2,
      linkedCardCount: 2,
    });
    expect(result.hasMore).toBe(true);
    expect(result.totalCount).toBe(2);
    expect(stats.getAllCalls).toContainEqual({
      ids: ['notes/note-hit-1', 'notes/note-revoked'],
      fieldMask: [...NOTE_PUBLIC_STORED_FIELDS],
    });
    expect(stats.getAllCalls).toContainEqual({
      ids: ['notes/ln-1'],
      fieldMask: ['visibleToUserIds'],
    });
    expect(stats.getAllCalls).toContainEqual({
      ids: ['cards/lc-1'],
      fieldMask: ['visibleToUserIds'],
    });
    expect(stats.getAllCalls).toContainEqual({
      ids: ['notes/ln-added'],
      fieldMask: ['visibleToUserIds'],
    });
    expect(stats.getAllCalls).toContainEqual({
      ids: ['cards/lc-added', 'cards/lc-hidden-added'],
      fieldMask: ['visibleToUserIds'],
    });

    // Zero matches should skip phase 2 getAll completely.
    const empty = createSpyFirestore({ cards, notes });
    const emptyRes = await searchNotesHandler(
      alex,
      { q: 'nonexistenttoken' },
      { db: empty.db, defaultLimit: 25, maxPageBytes: 15_000 },
    );
    expect(emptyRes.notes).toEqual([]);
    expect(emptyRes.totalCount).toBe(0);
    expect(empty.stats.getAllCalls).toEqual([]);
  });

  it('falls back cleanly without select/getAll while still slicing window.candidates before parsing in note handlers', async () => {
    const notes: StoredDoc[] = [
      makeNoteDoc({
        id: 'note-page-1',
        tags: ['index'],
        body: 'Furnace filter guide',
        updatedAt: '2026-06-05T00:00:00.000Z',
        searchTokens: ['furnace', 'filter'],
      }),
      // Off-page match intentionally missing required HouseholdNoteSchema fields; window slicing must skip parsing it.
      {
        id: 'note-offpage',
        data: {
          visibleToUserIds: ['user-alex'],
          archived: false,
          tags: ['index'],
          assignedUserIds: ['user-alex'],
          awareUserIds: [],
          updatedAt: '2026-06-01T00:00:00.000Z',
          searchTokens: ['furnace', 'filter'],
          linkedNoteIds: [],
          linkedCardIds: [],
        },
      },
    ];

    const fallbackDb = {
      collection(name: string) {
        const docs = name === 'notes' ? notes : [];
        const query = {
          where() {
            return query;
          },
          orderBy() {
            return query;
          },
          limit() {
            return query;
          },
          async get() {
            return {
              size: docs.length,
              docs: docs.map((doc) => ({ id: doc.id, data: () => ({ ...doc.data }) })),
            };
          },
        };
        return {
          where: () => query,
          orderBy: () => query,
          doc: (id: string) => ({
            id,
            async get() {
              const found = docs.find((d) => d.id === id);
              return { id, exists: found !== undefined, data: () => found?.data };
            },
          }),
        };
      },
    } as unknown as Firestore;

    const listRes = await listNotesHandler(
      alex,
      { tag: 'index', limit: 1 },
      { db: fallbackDb, defaultView: 'compact' },
    );
    expect(listRes.notes.map((n) => n.id)).toEqual(['note-page-1']);
    expect(listRes.hasMore).toBe(true);
    expect(listRes.totalCount).toBe(2);

    const searchRes = await searchNotesHandler(
      alex,
      { q: 'furnace filter', limit: 1 },
      { db: fallbackDb },
    );
    expect(searchRes.notes.map((n) => n.id)).toEqual(['note-page-1']);
    expect(searchRes.hasMore).toBe(true);
    expect(searchRes.totalCount).toBe(2);
  });

  it('coalesces assigned and aware user lookups into 1 read (or 0 when omitted) across card and note write handlers', async () => {
    const now = () => new Date('2026-05-10T16:00:00.000Z');

    // createCardHandler with both assignedUserIds and awareUserIds -> 1 users read
    const createCardSpy = createSpyFirestore({});
    const createdCard = await createCardHandler(
      alex,
      {
        title: 'Shared card',
        assignedUserIds: ['alex', '@alex'],
        awareUserIds: ['sam', 'user-sam'],
      },
      { db: createCardSpy.db, now, householdTimezone: 'America/New_York' },
    );
    expect(createCardSpy.stats.usersCollectionReads).toBe(1);
    expect(createdCard.body.card.assignedUserIds).toEqual(['user-alex']);
    expect(createdCard.body.card.awareUserIds).toEqual(['user-sam']);

    // createCardHandler with omitted assignedUserIds and empty awareUserIds -> 0 users reads, default [auth.userId]
    const createCardDefaultSpy = createSpyFirestore({});
    const createdDefaultCard = await createCardHandler(
      alex,
      { title: 'Default owner card' },
      { db: createCardDefaultSpy.db, now, householdTimezone: 'America/New_York' },
    );
    expect(createCardDefaultSpy.stats.usersCollectionReads).toBe(0);
    expect(createdDefaultCard.body.card.assignedUserIds).toEqual(['user-alex']);
    expect(createdDefaultCard.body.card.awareUserIds).toEqual([]);

    // updateCardHandler with both assignedUserIds and awareUserIds -> 1 users read
    const updateCardSpy = createSpyFirestore({
      cards: [makeCardDoc({ id: 'card-upd-1' })],
    });
    const updatedCard = await updateCardHandler(
      alex,
      'card-upd-1',
      {
        assignedUserIds: ['sam', '@sam'],
        awareUserIds: ['alex', 'user-alex'],
      },
      { db: updateCardSpy.db, now, householdTimezone: 'America/New_York' },
    );
    expect(updateCardSpy.stats.usersCollectionReads).toBe(1);
    expect(updatedCard.card.assignedUserIds).toEqual(['user-sam']);
    expect(updatedCard.card.awareUserIds).toEqual(['user-alex']);

    // updateCardHandler with both user lists omitted -> 0 users reads
    const updateCardNoUsersSpy = createSpyFirestore({
      cards: [makeCardDoc({ id: 'card-upd-2' })],
    });
    await updateCardHandler(
      alex,
      'card-upd-2',
      { title: 'Retitled without user change' },
      { db: updateCardNoUsersSpy.db, now, householdTimezone: 'America/New_York' },
    );
    expect(updateCardNoUsersSpy.stats.usersCollectionReads).toBe(0);

    // createNoteHandler with both assignedUserIds and awareUserIds -> 1 users read
    const createNoteSpy = createSpyFirestore({});
    const createdNote = await createNoteHandler(
      alex,
      {
        title: 'Shared note',
        body: 'Household notes',
        assignedUserIds: ['alex', '@alex'],
        awareUserIds: ['sam', 'user-sam'],
      },
      { db: createNoteSpy.db, now },
    );
    expect(createNoteSpy.stats.usersCollectionReads).toBe(1);
    expect(createdNote.body.note.assignedUserIds).toEqual(['user-alex']);
    expect(createdNote.body.note.awareUserIds).toEqual(['user-sam']);

    // createNoteHandler with omitted assignedUserIds and empty awareUserIds -> 0 users reads, default [auth.userId]
    const createNoteDefaultSpy = createSpyFirestore({});
    const createdDefaultNote = await createNoteHandler(
      alex,
      { title: 'Default owner note', body: 'Body' },
      { db: createNoteDefaultSpy.db, now },
    );
    expect(createNoteDefaultSpy.stats.usersCollectionReads).toBe(0);
    expect(createdDefaultNote.body.note.assignedUserIds).toEqual(['user-alex']);
    expect(createdDefaultNote.body.note.awareUserIds).toEqual([]);

    // updateNoteHandler with both assignedUserIds and awareUserIds -> 1 users read
    const updateNoteSpy = createSpyFirestore({
      notes: [makeNoteDoc({ id: 'note-upd-1' })],
    });
    const updatedNote = await updateNoteHandler(
      alex,
      'note-upd-1',
      {
        assignedUserIds: ['sam', '@sam'],
        awareUserIds: ['alex', 'user-alex'],
      },
      { db: updateNoteSpy.db, now },
    );
    expect(updateNoteSpy.stats.usersCollectionReads).toBe(1);
    expect(updatedNote.note.assignedUserIds).toEqual(['user-sam']);
    expect(updatedNote.note.awareUserIds).toEqual(['user-alex']);

    // updateNoteHandler with both user lists omitted -> 0 users reads
    const updateNoteNoUsersSpy = createSpyFirestore({
      notes: [makeNoteDoc({ id: 'note-upd-2' })],
    });
    await updateNoteHandler(
      alex,
      'note-upd-2',
      { title: 'Retitled note' },
      { db: updateNoteNoUsersSpy.db, now },
    );
    expect(updateNoteNoUsersSpy.stats.usersCollectionReads).toBe(0);
  });

  it('batches assignedTo and awareOf into 1 users read concurrent with scanByUpdatedAt in list_notes', async () => {
    const notes: StoredDoc[] = [
      makeNoteDoc({
        id: 'note-both',
        assignedUserIds: ['user-alex'],
        awareUserIds: ['user-sam'],
        visibleToUserIds: ['user-alex', 'user-sam'],
        updatedAt: '2026-06-05T00:00:00.000Z',
      }),
      makeNoteDoc({
        id: 'note-alex-only',
        assignedUserIds: ['user-alex'],
        awareUserIds: [],
        visibleToUserIds: ['user-alex'],
        updatedAt: '2026-06-04T00:00:00.000Z',
      }),
    ];

    const filtered = createSpyFirestore({ notes });
    const filteredRes = await listNotesHandler(
      alex,
      { assignedTo: 'alex', awareOf: '@sam' },
      { db: filtered.db },
    );
    expect(filteredRes.notes.map((n) => n.id)).toEqual(['note-both']);
    expect(filtered.stats.usersCollectionReads).toBe(1);
    expect(filtered.stats.maxConcurrentGets).toBeGreaterThanOrEqual(2);

    const unfiltered = createSpyFirestore({ notes });
    const unfilteredRes = await listNotesHandler(alex, {}, { db: unfiltered.db });
    expect(unfilteredRes.notes.map((n) => n.id)).toEqual(['note-both', 'note-alex-only']);
    expect(unfiltered.stats.usersCollectionReads).toBe(0);
  });

  it('preserves 400 UNKNOWN_USER (assigned-then-aware order) and 400 VALIDATION_ERROR on empty visibility', async () => {
    const now = () => new Date('2026-05-10T16:00:00.000Z');

    const expectUnknownUser = async (promise: Promise<unknown>, identifier: string) => {
      await expect(promise).rejects.toMatchObject({
        statusCode: 400,
        code: 'UNKNOWN_USER',
        details: { identifier },
      } satisfies Partial<AppError>);
    };

    const expectEmptyVisibility = async (promise: Promise<unknown>) => {
      await expect(promise).rejects.toMatchObject({
        statusCode: 400,
        code: 'VALIDATION_ERROR',
      } satisfies Partial<AppError>);
    };

    // Assigned-then-aware error ordering on unknown handles
    const createCardUnknown = createSpyFirestore({});
    await expectUnknownUser(
      createCardHandler(
        alex,
        {
          title: 'Bad users card',
          assignedUserIds: ['missing-assigned'],
          awareUserIds: ['missing-aware'],
        },
        { db: createCardUnknown.db, now, householdTimezone: 'America/New_York' },
      ),
      'missing-assigned',
    );
    expect(createCardUnknown.stats.usersCollectionReads).toBe(1);

    const updateCardUnknown = createSpyFirestore({
      cards: [makeCardDoc({ id: 'card-err-1' })],
    });
    await expectUnknownUser(
      updateCardHandler(
        alex,
        'card-err-1',
        { assignedUserIds: ['alex'], awareUserIds: ['missing-aware'] },
        { db: updateCardUnknown.db, now, householdTimezone: 'America/New_York' },
      ),
      'missing-aware',
    );
    expect(updateCardUnknown.stats.usersCollectionReads).toBe(1);

    const createNoteUnknown = createSpyFirestore({});
    await expectUnknownUser(
      createNoteHandler(
        alex,
        {
          title: 'Bad users note',
          body: 'Body',
          assignedUserIds: ['missing-assigned'],
          awareUserIds: ['missing-aware'],
        },
        { db: createNoteUnknown.db, now },
      ),
      'missing-assigned',
    );
    expect(createNoteUnknown.stats.usersCollectionReads).toBe(1);

    const updateNoteUnknown = createSpyFirestore({
      notes: [makeNoteDoc({ id: 'note-err-1' })],
    });
    await expectUnknownUser(
      updateNoteHandler(
        alex,
        'note-err-1',
        { assignedUserIds: ['alex'], awareUserIds: ['missing-aware'] },
        { db: updateNoteUnknown.db, now },
      ),
      'missing-aware',
    );
    expect(updateNoteUnknown.stats.usersCollectionReads).toBe(1);

    const listNotesUnknown = createSpyFirestore({});
    await expectUnknownUser(
      listNotesHandler(
        alex,
        { assignedTo: 'missing-assigned', awareOf: 'missing-aware' },
        { db: listNotesUnknown.db },
      ),
      'missing-assigned',
    );
    expect(listNotesUnknown.stats.usersCollectionReads).toBe(1);

    // Empty visibility fails with 400 VALIDATION_ERROR and performs 0 users reads
    const createCardEmpty = createSpyFirestore({});
    await expectEmptyVisibility(
      createCardHandler(
        alex,
        { title: 'Invisible card', assignedUserIds: [], awareUserIds: [] },
        { db: createCardEmpty.db, now, householdTimezone: 'America/New_York' },
      ),
    );
    expect(createCardEmpty.stats.usersCollectionReads).toBe(0);

    const updateCardEmpty = createSpyFirestore({
      cards: [makeCardDoc({ id: 'card-empty-1' })],
    });
    await expectEmptyVisibility(
      updateCardHandler(
        alex,
        'card-empty-1',
        { assignedUserIds: [], awareUserIds: [] },
        { db: updateCardEmpty.db, now, householdTimezone: 'America/New_York' },
      ),
    );
    expect(updateCardEmpty.stats.usersCollectionReads).toBe(0);

    const createNoteEmpty = createSpyFirestore({});
    await expectEmptyVisibility(
      createNoteHandler(
        alex,
        { title: 'Invisible note', body: 'Body', assignedUserIds: [], awareUserIds: [] },
        { db: createNoteEmpty.db, now },
      ),
    );
    expect(createNoteEmpty.stats.usersCollectionReads).toBe(0);

    const updateNoteEmpty = createSpyFirestore({
      notes: [makeNoteDoc({ id: 'note-empty-1' })],
    });
    await expectEmptyVisibility(
      updateNoteHandler(
        alex,
        'note-empty-1',
        { assignedUserIds: [], awareUserIds: [] },
        { db: updateNoteEmpty.db, now },
      ),
    );
    expect(updateNoteEmpty.stats.usersCollectionReads).toBe(0);
  });
});
