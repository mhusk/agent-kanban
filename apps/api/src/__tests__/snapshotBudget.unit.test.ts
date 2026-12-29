import { describe, expect, it } from 'vitest';
import { CardSchema, type Card } from '@agent-kanban/shared';
import type { Firestore } from 'firebase-admin/firestore';
import {
  workspaceSnapshotHandler,
  type SnapshotCardSummary,
  type WorkspaceSnapshotResult,
} from '../handlers/priorities.js';
import { MCP_PAGE_BYTE_BUDGET, jsonUtf8Bytes } from '../lib/responseBudget.js';
import { DEFAULT_MCP_MAX_RESPONSE_BYTES, okToolResult } from '../mcp/server.js';
import type { AuthContext } from '../types/express.js';

const NOW = new Date('2026-06-01T16:00:00.000Z');
const TZ = 'America/New_York';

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

const seedUsers = [
  {
    id: 'user-alex',
    handle: 'alex',
    displayName: 'Alex Rivera',
    email: 'alex@example.test',
    role: 'admin',
    workosUserId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'user-sam',
    handle: 'sam',
    displayName: 'Sam Rivera',
    email: 'sam@example.test',
    role: 'member',
    workosUserId: null,
    createdAt: '2026-01-01T00:05:00.000Z',
  },
];

interface StoredDoc {
  id: string;
  data: Record<string, unknown>;
}

interface Filter {
  field: string;
  op: 'array-contains' | '==' | 'in';
  value: unknown;
}

interface FakeDbStats {
  selects: Array<{ collection: string; fields: string[] }>;
  countQueries: Array<{ collection: string; filters: Filter[] }>;
  getAllCalls: Array<{ ids: string[]; fieldMask?: string[] }>;
}

function projectFields(data: Record<string, unknown>, fields?: string[]): Record<string, unknown> {
  if (!fields) {
    return { ...data };
  }
  const projected: Record<string, unknown> = {};
  for (const field of fields) {
    if (field in data) {
      projected[field] = data[field];
    }
  }
  return projected;
}

function matchesFilter(doc: StoredDoc, filter: Filter): boolean {
  const value = doc.data[filter.field];
  if (filter.op === 'array-contains') {
    return Array.isArray(value) && value.includes(filter.value);
  }
  if (filter.op === 'in') {
    return Array.isArray(filter.value) && filter.value.includes(value);
  }
  return value === filter.value;
}

function makeCardDoc(overrides: Partial<Card> & { id: string }): StoredDoc {
  const { id, ...rest } = overrides;
  const parsed = CardSchema.parse({
    id,
    title: `Card ${id}`,
    description: '',
    status: 'todo',
    tags: [],
    assignedUserIds: ['user-alex'],
    awareUserIds: [],
    visibleToUserIds: ['user-alex'],
    priorityScore: 50,
    priorityReason: null,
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
    searchTokens: ['card'],
    ...rest,
  });
  const { id: _ignored, ...stored } = parsed;
  return { id, data: stored };
}

function createFakeDb(seed: {
  cards: StoredDoc[];
  comments?: Record<string, StoredDoc[]>;
  users?: StoredDoc[];
}): { db: Firestore; commentQueries: string[]; stats: FakeDbStats } {
  const comments = seed.comments ?? {};
  const users = seed.users ?? seedUsers.map((u) => ({ id: u.id, data: { ...u } }));
  const commentQueries: string[] = [];
  const stats: FakeDbStats = {
    selects: [],
    countQueries: [],
    getAllCalls: [],
  };

  class FakeQuery {
    private readonly filters: Filter[] = [];
    private selectedFields: string[] | undefined;

    constructor(
      private readonly colName: string,
      private readonly docs: readonly StoredDoc[],
    ) {}

    where(field: string, op: Filter['op'], value: unknown): this {
      this.filters.push({ field, op, value });
      return this;
    }

    select(...fields: string[]): this {
      this.selectedFields = fields;
      stats.selects.push({ collection: this.colName, fields });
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
      const matched = this.docs.filter((doc) =>
        this.filters.every((filter) => matchesFilter(doc, filter)),
      );
      return {
        size: matched.length,
        docs: matched.map((doc) => ({
          id: doc.id,
          data: () => projectFields(doc.data, this.selectedFields),
        })),
      };
    }
  }

  const db = {
    collection(name: string) {
      if (name === 'users') {
        return new FakeQuery('users', users);
      }
      if (name === 'cards') {
        return {
          where: (field: string, op: Filter['op'], value: unknown) =>
            new FakeQuery('cards', seed.cards).where(field, op, value),
          select: (...fields: string[]) => new FakeQuery('cards', seed.cards).select(...fields),
          doc(id: string) {
            return {
              collectionName: 'cards',
              id,
              collection(sub: string) {
                if (sub !== 'comments') {
                  throw new Error(`Unexpected subcollection ${sub}`);
                }
                return {
                  orderBy() {
                    return {
                      limit() {
                        return {
                          async get() {
                            commentQueries.push(id);
                            const entries = comments[id] ?? [];
                            return {
                              docs: entries.slice(0, 1).map((doc) => ({
                                id: doc.id,
                                data: () => ({ ...doc.data }),
                              })),
                            };
                          },
                        };
                      },
                    };
                  },
                };
              },
            };
          },
        };
      }
      throw new Error(`Unexpected collection ${name}`);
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
      stats.getAllCalls.push({
        ids: refs.map((ref) => `${ref.collectionName}/${ref.id}`),
        fieldMask,
      });
      return refs.map((ref) => {
        const docs = ref.collectionName === 'cards' ? seed.cards : [];
        const found = docs.find((d) => d.id === ref.id);
        return {
          id: ref.id,
          exists: found !== undefined,
          data: () => (found ? projectFields(found.data, fieldMask) : undefined),
        };
      });
    },
  } as unknown as Firestore;

  return { db, commentQueries, stats };
}

function deferIso(daysAhead: number): string {
  return new Date(NOW.getTime() + daysAhead * 86_400_000).toISOString();
}

const MCP_DEPS = {
  householdTimezone: TZ,
  now: () => NOW,
  defaultView: 'compact' as const,
  defaultLimit: 25,
  maxPageBytes: MCP_PAGE_BYTE_BUDGET,
};

function makeDeferredCards(count: number, extra: Partial<Card> = {}): StoredDoc[] {
  return Array.from({ length: count }, (_, i) =>
    makeCardDoc({
      id: `deferred-${String(i).padStart(2, '0')}`,
      title: `Deferred household task ${String(i).padStart(2, '0')}`,
      deferUntil: deferIso(i + 1),
      tags: ['maintenance'],
      ...extra,
    }),
  );
}

function makeOpenCards(count: number, extra: Partial<Card> = {}): StoredDoc[] {
  return Array.from({ length: count }, (_, i) =>
    makeCardDoc({
      id: `open-${String(i).padStart(2, '0')}`,
      title: `Open household task ${String(i).padStart(2, '0')}`,
      priorityScore: Math.max(0, 100 - i),
      tags: ['home'],
      ...extra,
    }),
  );
}

describe('workspaceSnapshotHandler response budget', () => {
  it('fits 30 open cards and 40 deferred cards across MCP pages with reserved deferred slice on page 1', async () => {
    const cards = [...makeOpenCards(30), ...makeDeferredCards(40)];
    const { db } = createFakeDb({ cards });

    const seenOpenIds: string[] = [];
    let cursor: string | undefined;
    let pages = 0;

    let firstPage: WorkspaceSnapshotResult | undefined;
    do {
      const page = await workspaceSnapshotHandler(alex, {
        ...MCP_DEPS,
        db,
        query: cursor ? { cursor } : {},
      });
      expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(MCP_PAGE_BYTE_BUDGET);
      expect(okToolResult(page).isError).not.toBe(true);
      expect(page.returned).toBe(page.cards.length);
      expect(page.counts.deferred).toBe(40);
      expect(page.totalOpenCount).toBe(30);

      if (pages === 0) {
        firstPage = page;
        expect(page.cards.length).toBeGreaterThan(0);
        expect(page.deferredCards.length).toBeGreaterThan(0);
        expect(page.deferredCards.length).toBeLessThan(40);
        expect(page.deferredTruncated).toBe(true);
        // Soonest-waking deferred cards first.
        expect(page.deferredCards.map((c) => c.id)).toEqual(
          page.deferredCards.map((_, i) => `deferred-${String(i).padStart(2, '0')}`),
        );
      } else {
        expect(page.deferredCards).toEqual([]);
        expect(page.deferredTruncated).toBeUndefined();
      }

      seenOpenIds.push(...page.cards.map((c) => c.id));
      cursor = page.nextCursor ?? undefined;
      pages += 1;
    } while (cursor !== undefined && pages < 20);

    expect(firstPage).toBeDefined();
    expect(cursor).toBeUndefined();
    expect(pages).toBeGreaterThanOrEqual(2);
    expect(new Set(seenOpenIds).size).toBe(30);
    expect(seenOpenIds).toHaveLength(30);
  });

  it('fills leftover page 1 budget with deferred cards when all open cards fit', async () => {
    const cards = [...makeOpenCards(5), ...makeDeferredCards(40)];
    const { db } = createFakeDb({ cards });

    const page = await workspaceSnapshotHandler(alex, { ...MCP_DEPS, db, query: {} });
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(MCP_PAGE_BYTE_BUDGET);
    expect(okToolResult(page).isError).not.toBe(true);
    expect(page.cards).toHaveLength(5);
    expect(page.returned).toBe(5);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
    expect(page.deferredCards.length).toBeGreaterThan(0);
    expect(page.deferredCards.length).toBeLessThan(40);
    expect(page.deferredTruncated).toBe(true);
    expect(page.deferredCards[0]?.id).toBe('deferred-00');
  });

  it('packs soonest-waking deferred cards within budget when there are zero open cards', async () => {
    const { db } = createFakeDb({ cards: makeDeferredCards(40) });

    const page = await workspaceSnapshotHandler(alex, { ...MCP_DEPS, db, query: {} });
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(MCP_PAGE_BYTE_BUDGET);
    expect(okToolResult(page).isError).not.toBe(true);
    expect(page.returned).toBe(0);
    expect(page.cards).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(page.nextCursor).toBeNull();
    expect(page.deferredCards.length).toBeGreaterThan(0);
    expect(page.deferredCards.length).toBeLessThan(40);
    expect(page.deferredTruncated).toBe(true);
    expect(page.deferredCards[0]?.id).toBe('deferred-00');
  });

  it('trims an oversized full-view open card and caps full-mode comment fan-out', async () => {
    const hugeOpen = makeCardDoc({
      id: 'open-huge',
      title: 'Huge open card',
      description: 'd'.repeat(19_500),
      commentCount: 2,
      priorityScore: 100,
      pinned: true,
    });
    const moreOpen = makeOpenCards(25, { commentCount: 1 });
    const deferred = makeDeferredCards(30, { commentCount: 1 });
    const comments: Record<string, StoredDoc[]> = {
      'open-huge': [
        {
          id: 'cmt-huge',
          data: {
            cardId: 'open-huge',
            actorType: 'human',
            actorId: 'user-alex',
            agentName: null,
            platform: null,
            text: 'c'.repeat(9_500),
            mentions: [],
            mentionedAgentConnectionIds: [],
            createdAt: '2026-05-30T12:00:00.000Z',
          },
        },
      ],
    };
    const { db, commentQueries } = createFakeDb({
      cards: [hugeOpen, ...moreOpen, ...deferred],
      comments,
    });

    const page = await workspaceSnapshotHandler(alex, {
      ...MCP_DEPS,
      db,
      query: { view: 'full' },
    });
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(MCP_PAGE_BYTE_BUDGET);
    expect(okToolResult(page).isError).not.toBe(true);
    expect(page.cards).toHaveLength(1);
    const card = page.cards[0] as SnapshotCardSummary & { textTrimmed?: true };
    expect(card.id).toBe('open-huge');
    expect(card.textTrimmed).toBe(true);
    expect(card.description.length).toBeLessThan(19_500);
    // Fan-out capped per side to ceil(15_000 / 700) = 22 instead of 26 + 30 = 56.
    const maxFullBatch = Math.ceil(MCP_PAGE_BYTE_BUDGET / 700);
    expect(commentQueries.length).toBeLessThanOrEqual(maxFullBatch * 2);
  });

  it('trims an oversized full-view deferred card when there are zero open cards', async () => {
    const hugeDeferred = makeCardDoc({
      id: 'deferred-huge',
      title: 'Huge deferred card',
      description: 'z'.repeat(19_500),
      deferUntil: deferIso(2),
    });
    const { db } = createFakeDb({ cards: [hugeDeferred] });

    const page = await workspaceSnapshotHandler(alex, {
      ...MCP_DEPS,
      db,
      query: { view: 'full' },
    });
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(MCP_PAGE_BYTE_BUDGET);
    expect(okToolResult(page).isError).not.toBe(true);
    expect(page.cards).toEqual([]);
    expect(page.deferredCards).toHaveLength(1);
    const deferred = page.deferredCards[0] as SnapshotCardSummary & { textTrimmed?: true };
    expect(deferred.id).toBe('deferred-huge');
    expect(deferred.textTrimmed).toBe(true);
    expect(deferred.description.length).toBeLessThan(19_500);
    expect(page.deferredTruncated).toBeUndefined();
  });

  it('truncates large tag lists keeping highest openCount tags first while still returning open cards', async () => {
    const manyTags = Array.from({ length: 300 }, (_, i) => `tag-${String(i).padStart(3, '0')}`);
    const cards = [
      makeCardDoc({
        id: 'open-tagged-top',
        title: 'Primary tagged card',
        priorityScore: 100,
        tags: ['top-priority-tag'],
      }),
      ...Array.from({ length: 5 }, (_, i) =>
        makeCardDoc({
          id: `open-tag-bag-${i}`,
          title: `Tag bag ${i}`,
          priorityScore: 50 - i,
          tags: ['top-priority-tag', ...manyTags.slice(i * 60, (i + 1) * 60)],
        }),
      ),
    ];
    const { db } = createFakeDb({ cards });

    const page = await workspaceSnapshotHandler(alex, { ...MCP_DEPS, db, query: {} });
    expect(jsonUtf8Bytes(page)).toBeLessThanOrEqual(MCP_PAGE_BYTE_BUDGET);
    expect(okToolResult(page).isError).not.toBe(true);
    expect(page.tagsTruncated).toBe(true);
    expect(page.tags.length).toBeGreaterThan(0);
    expect(page.tags.length).toBeLessThan(301);
    expect(page.tags[0]).toEqual({ tag: 'top-priority-tag', openCount: 6 });
    expect(page.cards.length).toBeGreaterThan(0);
  });

  it('leaves unpaged REST snapshots complete and untrimmed even above the MCP cap', async () => {
    const cards = [
      ...makeOpenCards(10, { description: 'r'.repeat(2_000) }),
      ...makeDeferredCards(40),
    ];
    const { db } = createFakeDb({ cards });

    const rest = await workspaceSnapshotHandler(alex, {
      db,
      householdTimezone: TZ,
      now: () => NOW,
    });
    expect(jsonUtf8Bytes(rest)).toBeGreaterThan(DEFAULT_MCP_MAX_RESPONSE_BYTES);
    expect(rest.cards).toHaveLength(10);
    expect(rest.deferredCards).toHaveLength(40);
    expect(rest.hasMore).toBe(false);
    expect(rest.nextCursor).toBeNull();
    expect(rest.deferredTruncated).toBeUndefined();
    expect(rest.tagsTruncated).toBeUndefined();
    expect(rest.usersTruncated).toBeUndefined();
    expect((rest.cards[0] as { textTrimmed?: true }).textTrimmed).toBeUndefined();
  });

  it('does not read full done documents or transfer checklists and links for off-page cards', async () => {
    const openCards = makeOpenCards(30, {
      links: [{ id: 'lnk-1', url: 'https://example.test/open', label: 'Open link' }],
      checklists: [
        {
          id: 'chk-1',
          title: 'Steps',
          items: [
            { id: 'item-1', text: 'Step 1', checked: true, declined: false, due: null },
            { id: 'item-2', text: 'Step 2', checked: false, declined: false, due: null },
          ],
        },
      ],
    });
    const doneCards = Array.from({ length: 20 }, (_, i) =>
      makeCardDoc({
        id: `done-${String(i).padStart(2, '0')}`,
        status: 'done',
        description: 'x'.repeat(2_000),
        tags: ['completed-tag'],
        links: [{ id: `lnk-done-${i}`, url: 'https://example.test/done', label: 'Done link' }],
      }),
    );
    const { db, stats } = createFakeDb({ cards: [...openCards, ...doneCards] });

    const page = await workspaceSnapshotHandler(alex, {
      ...MCP_DEPS,
      db,
      query: { view: 'compact', limit: 5 },
    });

    expect(page.counts.done).toBe(20);
    expect(page.totalOpenCount).toBe(30);
    expect(page.cards).toHaveLength(5);
    expect(page.tags).toContainEqual({ tag: 'completed-tag', openCount: 0 });
    for (const card of page.cards) {
      expect(card.checklistCounts).toEqual({ checked: 1, total: 2 });
      expect(card.linkCount).toBe(1);
    }

    expect(stats.countQueries).toHaveLength(1);
    for (const sel of stats.selects) {
      expect(sel.fields).not.toContain('description');
      expect(sel.fields).not.toContain('checklists');
      expect(sel.fields).not.toContain('links');
    }
    expect(stats.getAllCalls).toHaveLength(1);
    expect(stats.getAllCalls[0]?.ids).toEqual([
      'cards/open-00',
      'cards/open-01',
      'cards/open-02',
      'cards/open-03',
      'cards/open-04',
    ]);
  });
});
