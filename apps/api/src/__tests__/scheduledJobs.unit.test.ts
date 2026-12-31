import type { Firestore } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';
import { CardSchema, type Card } from '@agent-kanban/shared';
import {
  DAILY_ARCHIVE_QUERY_LIMIT,
  DAILY_PRUNE_QUERY_LIMIT,
  DONE_ARCHIVE_SELECT_FIELDS,
  runDailyMaintenance,
  WEBHOOK_DELIVERY_PRUNE_SELECT_FIELDS,
} from '../jobs/dailyMaintenance.js';
import {
  CHECK_BACK_SCAN_SELECT_FIELDS,
  DUE_SCAN_SELECT_FIELDS,
  DUE_SCANNER_ACTION_QUERY_LIMIT,
  DUE_SCANNER_SCAN_QUERY_LIMIT,
  runDueScanner,
} from '../jobs/dueScanner.js';
import { mapWithConcurrency, SCHEDULED_JOB_CONCURRENCY } from '../lib/concurrency.js';

interface StoredDoc {
  id: string;
  data: Record<string, unknown>;
}

interface Filter {
  field: string;
  op: '==' | '>' | '<=' | '<' | 'in';
  value: unknown;
}

interface QueryRecord {
  collection: string;
  filters: Filter[];
  selectFields: string[] | undefined;
  limit: number | undefined;
}

interface SpyStats {
  queries: QueryRecord[];
  transactionCount: number;
  batchCommitCount: number;
  maxConcurrentQueries: number;
  maxConcurrentTransactions: number;
  maxConcurrentBatchCommits: number;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function projectFields(data: Record<string, unknown>, fields?: string[]): Record<string, unknown> {
  if (fields === undefined) {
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
  const val = doc.data[filter.field];
  switch (filter.op) {
    case '==':
      return val === filter.value;
    case '>':
      return typeof val === 'string' && typeof filter.value === 'string' && val > filter.value;
    case '<=':
      return typeof val === 'string' && typeof filter.value === 'string' && val <= filter.value;
    case '<':
      return typeof val === 'string' && typeof filter.value === 'string' && val < filter.value;
    case 'in':
      return Array.isArray(filter.value) && filter.value.includes(val);
  }
}

function createJobSpyFirestore(
  seed: Record<string, StoredDoc[]>,
  options: { delayMs?: number } = {},
) {
  const delayMs = options.delayMs ?? 5;
  const collections = new Map<string, Map<string, Record<string, unknown>>>();
  for (const [col, docs] of Object.entries(seed)) {
    const map = new Map<string, Record<string, unknown>>();
    for (const d of docs) {
      map.set(d.id, { ...d.data });
    }
    collections.set(col, map);
  }

  const stats: SpyStats = {
    queries: [],
    transactionCount: 0,
    batchCommitCount: 0,
    maxConcurrentQueries: 0,
    maxConcurrentTransactions: 0,
    maxConcurrentBatchCommits: 0,
  };
  let inFlightQueries = 0;
  let inFlightTx = 0;
  let inFlightBatches = 0;
  let autoId = 0;

  const getColMap = (name: string) => {
    let map = collections.get(name);
    if (!map) {
      map = new Map();
      collections.set(name, map);
    }
    return map;
  };

  class SpyQuery {
    private readonly filters: Filter[] = [];
    private selectedFields: string[] | undefined;
    private limitN: number | undefined;

    constructor(private readonly colName: string) {}

    where(field: string, op: Filter['op'], value: unknown): this {
      this.filters.push({ field, op, value });
      return this;
    }

    select(...fields: string[]): this {
      this.selectedFields = fields;
      return this;
    }

    limit(count: number): this {
      this.limitN = count;
      return this;
    }

    async get() {
      inFlightQueries += 1;
      stats.maxConcurrentQueries = Math.max(stats.maxConcurrentQueries, inFlightQueries);
      stats.queries.push({
        collection: this.colName,
        filters: [...this.filters],
        selectFields: this.selectedFields,
        limit: this.limitN,
      });
      await delay(delayMs);
      try {
        const colMap = getColMap(this.colName);
        let rows: StoredDoc[] = [];
        for (const [id, data] of colMap.entries()) {
          const doc = { id, data };
          if (this.filters.every((f) => matchesFilter(doc, f))) {
            rows.push(doc);
          }
        }
        if (this.limitN !== undefined) {
          rows = rows.slice(0, this.limitN);
        }
        return {
          size: rows.length,
          docs: rows.map((row) => ({
            id: row.id,
            ref: { collectionName: this.colName, id: row.id },
            data: () => projectFields(row.data, this.selectedFields),
          })),
        };
      } finally {
        inFlightQueries -= 1;
      }
    }
  }

  const runTransaction = vi.fn(async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
    stats.transactionCount += 1;
    inFlightTx += 1;
    stats.maxConcurrentTransactions = Math.max(stats.maxConcurrentTransactions, inFlightTx);
    await delay(delayMs);
    try {
      const tx = {
        async get(ref: { collectionName: string; id: string }) {
          const data = getColMap(ref.collectionName).get(ref.id);
          return {
            id: ref.id,
            exists: data !== undefined,
            data: () => (data ? { ...data } : undefined),
          };
        },
        update(ref: { collectionName: string; id: string }, patch: Record<string, unknown>) {
          const existing = getColMap(ref.collectionName).get(ref.id);
          if (existing) {
            getColMap(ref.collectionName).set(ref.id, { ...existing, ...patch });
          }
        },
        set(ref: { collectionName: string; id: string }, data: Record<string, unknown>) {
          getColMap(ref.collectionName).set(ref.id, { ...data });
        },
      };
      return await fn(tx);
    } finally {
      inFlightTx -= 1;
    }
  });

  const db = {
    collection(name: string) {
      return {
        where: (field: string, op: Filter['op'], value: unknown) =>
          new SpyQuery(name).where(field, op, value),
        select: (...fields: string[]) => new SpyQuery(name).select(...fields),
        limit: (count: number) => new SpyQuery(name).limit(count),
        get: () => new SpyQuery(name).get(),
        doc(id?: string) {
          const docId = id ?? `auto-${++autoId}`;
          return { collectionName: name, id: docId };
        },
      };
    },
    runTransaction,
    batch() {
      const deletions: Array<{ collectionName: string; id: string }> = [];
      return {
        delete(ref: { collectionName: string; id: string }) {
          deletions.push(ref);
        },
        async commit() {
          stats.batchCommitCount += 1;
          inFlightBatches += 1;
          stats.maxConcurrentBatchCommits = Math.max(
            stats.maxConcurrentBatchCommits,
            inFlightBatches,
          );
          await delay(delayMs);
          try {
            for (const ref of deletions) {
              getColMap(ref.collectionName).delete(ref.id);
            }
          } finally {
            inFlightBatches -= 1;
          }
        },
      };
    },
  };

  return {
    db: db as unknown as Firestore,
    runTransaction,
    stats,
    collections,
  };
}

function makeCardDoc(overrides: Partial<Card> & { id: string }): StoredDoc {
  const card = CardSchema.parse({
    title: `Card ${overrides.id}`,
    description: 'Detailed description',
    status: 'todo',
    tags: ['home'],
    assignedUserIds: ['user-alex'],
    awareUserIds: [],
    visibleToUserIds: ['user-alex'],
    priorityScore: 50,
    priorityReason: null,
    due: null,
    dueFirm: false,
    dueHasTime: false,
    recurrence: null,
    archived: false,
    enteredStatusAt: '2026-05-01T12:00:00.000Z',
    lastTouchedAt: '2026-05-01T12:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-05-01T12:00:00.000Z',
    updatedAt: '2026-05-01T12:00:00.000Z',
    searchTokens: ['home'],
    trelloUrl: null,
    trelloShortLink: null,
    dueSoonNotifiedAt: null,
    overdueNotifiedAt: null,
    ...overrides,
  });
  return { id: card.id, data: { ...card } };
}

describe('mapWithConcurrency', () => {
  it('bounds in-flight work, preserves order, and handles empty input', async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);

    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 20 }, (_, i) => i);
    const results = await mapWithConcurrency(items, 4, async (item) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await delay(5);
      inFlight -= 1;
      return item * 2;
    });

    expect(peak).toBe(4);
    expect(results).toEqual(items.map((n) => n * 2));
  });

  it('stops starting new items and propagates the first error', async () => {
    let started = 0;
    await expect(
      mapWithConcurrency([0, 1, 2, 3, 4, 5, 6, 7], 2, async (item) => {
        started += 1;
        await delay(5);
        if (item === 1) {
          throw new Error('boom');
        }
        return item;
      }),
    ).rejects.toThrow('boom');
    expect(started).toBeLessThan(8);
  });
});

describe('runDueScanner optimizations', () => {
  it('skips already-notified, done, and unbackfilled legacy check-back cards with zero transactions on pass 2', async () => {
    const now = new Date('2026-08-20T12:00:00.000Z');
    const pastIso = '2026-08-19T12:00:00.000Z';

    const legacyCard = makeCardDoc({
      id: 'cb-legacy',
      status: 'blocked',
      checkBackAt: pastIso,
    });
    delete legacyCard.data.checkBackNotifiedAt;

    const cards: StoredDoc[] = [
      legacyCard,
      ...Array.from({ length: 20 }, (_, i) =>
        makeCardDoc({
          id: `cb-active-${i}`,
          status: 'blocked',
          checkBackAt: pastIso,
          checkBackNotifiedAt: null,
        }),
      ),
      ...Array.from({ length: 5 }, (_, i) =>
        makeCardDoc({
          id: `cb-done-${i}`,
          status: 'done',
          checkBackAt: pastIso,
          checkBackNotifiedAt: null,
        }),
      ),
    ];

    const { db, runTransaction, stats } = createJobSpyFirestore({
      cards,
      events: [],
      activity: [],
    });

    const pass1 = await runDueScanner(now, 'UTC', { db });
    expect(pass1.checkBackDueEmitted).toBe(20);
    expect(runTransaction).toHaveBeenCalledTimes(20);
    expect(stats.maxConcurrentTransactions).toBeGreaterThan(1);
    expect(stats.maxConcurrentTransactions).toBeLessThanOrEqual(SCHEDULED_JOB_CONCURRENCY);

    runTransaction.mockClear();

    const pass2 = await runDueScanner(now, 'UTC', { db });
    expect(pass2.checkBackDueEmitted).toBe(0);
    expect(runTransaction).toHaveBeenCalledTimes(0);
  });

  it('applies .select() projections, .limit() caps, parallel scan queries, and bounded transaction concurrency', async () => {
    const now = new Date('2026-08-20T12:00:00.000Z');
    const dueCards = Array.from({ length: 20 }, (_, i) =>
      makeCardDoc({
        id: `due-${i}`,
        status: 'todo',
        due: '2026-08-21',
        dueHasTime: false,
      }),
    );

    const { db, stats } = createJobSpyFirestore({
      cards: dueCards,
      events: [],
      activity: [],
    });

    const result = await runDueScanner(now, 'UTC', { db });
    expect(result.scanned).toBe(20);
    expect(result.dueSoonEmitted).toBe(20);
    expect(stats.maxConcurrentQueries).toBeGreaterThanOrEqual(3);
    expect(stats.maxConcurrentTransactions).toBeGreaterThan(1);
    expect(stats.maxConcurrentTransactions).toBeLessThanOrEqual(SCHEDULED_JOB_CONCURRENCY);

    const wakeQuery = stats.queries.find((q) => q.filters.some((f) => f.field === 'deferUntil'));
    const followUpQuery = stats.queries.find((q) =>
      q.filters.some((f) => f.field === 'followUpAt'),
    );
    const checkBackQuery = stats.queries.find((q) =>
      q.filters.some((f) => f.field === 'checkBackAt'),
    );
    const dueQuery = stats.queries.find((q) => q.filters.some((f) => f.field === 'due'));

    expect(wakeQuery?.selectFields).toEqual([]);
    expect(wakeQuery?.limit).toBe(DUE_SCANNER_ACTION_QUERY_LIMIT);

    expect(followUpQuery?.selectFields).toEqual([]);
    expect(followUpQuery?.limit).toBe(DUE_SCANNER_ACTION_QUERY_LIMIT);

    expect(checkBackQuery?.selectFields).toEqual([...CHECK_BACK_SCAN_SELECT_FIELDS]);
    expect(checkBackQuery?.limit).toBe(DUE_SCANNER_SCAN_QUERY_LIMIT);

    expect(dueQuery?.selectFields).toEqual([...DUE_SCAN_SELECT_FIELDS]);
    expect(dueQuery?.limit).toBe(DUE_SCANNER_SCAN_QUERY_LIMIT);
  });

  it('emits both card.unsnoozed and card.due_soon in the same run for a newly woken card due within 2 days', async () => {
    const now = new Date('2026-08-20T12:00:00.000Z');
    const card = makeCardDoc({
      id: 'wake-and-due',
      status: 'todo',
      deferUntil: '2026-08-20T10:00:00.000Z',
      due: '2026-08-21',
      dueHasTime: false,
    });

    const { db, collections } = createJobSpyFirestore({
      cards: [card],
      events: [],
      activity: [],
    });

    const result = await runDueScanner(now, 'UTC', { db });
    expect(result.unsnoozedEmitted).toBe(1);
    expect(result.dueSoonEmitted).toBe(1);

    const emittedTypes = Array.from(collections.get('events')?.values() ?? []).map(
      (event) => event.type,
    );
    expect(emittedTypes).toContain('card.unsnoozed');
    expect(emittedTypes).toContain('card.due_soon');
  });
});

describe('runDailyMaintenance optimizations', () => {
  it('applies .select() projections, .limit() caps, parallel pruning queries, and bounded concurrency for archive tx and delete batches', async () => {
    const now = new Date('2026-08-20T08:00:00.000Z');
    const thirtyOneDaysAgo = new Date(now.getTime() - 31 * 86_400_000).toISOString();
    const pastIso = '2026-08-19T08:00:00.000Z';

    const doneCards: StoredDoc[] = [
      ...Array.from({ length: 16 }, (_, i) =>
        makeCardDoc({
          id: `done-${i}`,
          status: 'done',
          enteredStatusAt: thirtyOneDaysAgo,
        }),
      ),
      makeCardDoc({
        id: 'done-recurring',
        status: 'done',
        enteredStatusAt: thirtyOneDaysAgo,
        recurrence: {
          type: 'interval_after_completion',
          every: 7,
          unit: 'days',
          timezone: 'UTC',
        },
      }),
    ];

    const events: StoredDoc[] = Array.from({ length: 450 }, (_, i) => ({
      id: `evt-${i}`,
      data: { id: `evt-${i}`, createdAt: thirtyOneDaysAgo, payload: { big: 'x'.repeat(100) } },
    }));
    const webhookDeliveries: StoredDoc[] = [
      ...Array.from({ length: 450 }, (_, i) => ({
        id: `del-done-${i}`,
        data: {
          id: `del-done-${i}`,
          status: i % 2 === 0 ? 'succeeded' : 'failed',
          updatedAt: thirtyOneDaysAgo,
        },
      })),
      {
        id: 'del-pending',
        data: { id: 'del-pending', status: 'pending', updatedAt: thirtyOneDaysAgo },
      },
    ];
    const idempotencyKeys: StoredDoc[] = Array.from({ length: 450 }, (_, i) => ({
      id: `idem-${i}`,
      data: { key: `k-${i}`, expiresAt: pastIso },
    }));

    const { db, runTransaction, stats, collections } = createJobSpyFirestore({
      cards: doneCards,
      events,
      webhookDeliveries,
      idempotencyKeys,
      activity: [],
    });

    const summary = await runDailyMaintenance(now, {
      db,
      autoArchiveDays: 30,
      backupBucket: null,
    });

    expect(summary).toEqual({
      archivedCount: 16,
      prunedEventsCount: 450,
      prunedDeliveriesCount: 450,
      prunedIdempotencyKeysCount: 450,
      backupOutputUri: null,
    });

    // Recurring done card was pre-filtered out before opening a transaction.
    expect(runTransaction).toHaveBeenCalledTimes(16);
    expect(collections.get('cards')?.get('done-recurring')?.archived).toBe(false);
    expect(collections.get('webhookDeliveries')?.has('del-pending')).toBe(true);

    // Parallel pruning queries and bounded concurrency for transactions & delete batches.
    expect(stats.maxConcurrentQueries).toBeGreaterThanOrEqual(3);
    expect(stats.maxConcurrentTransactions).toBeGreaterThan(1);
    expect(stats.maxConcurrentTransactions).toBeLessThanOrEqual(SCHEDULED_JOB_CONCURRENCY);
    // 1,350 refs / 400 per batch = 4 batches committed in parallel.
    expect(stats.batchCommitCount).toBe(4);
    expect(stats.maxConcurrentBatchCommits).toBeGreaterThan(1);
    expect(stats.maxConcurrentBatchCommits).toBeLessThanOrEqual(SCHEDULED_JOB_CONCURRENCY);

    const doneQuery = stats.queries.find((q) => q.collection === 'cards');
    const eventsQuery = stats.queries.find((q) => q.collection === 'events');
    const deliveriesQuery = stats.queries.find((q) => q.collection === 'webhookDeliveries');
    const idempotencyQuery = stats.queries.find((q) => q.collection === 'idempotencyKeys');

    expect(doneQuery?.selectFields).toEqual([...DONE_ARCHIVE_SELECT_FIELDS]);
    expect(doneQuery?.limit).toBe(DAILY_ARCHIVE_QUERY_LIMIT);

    expect(eventsQuery?.selectFields).toEqual([]);
    expect(eventsQuery?.limit).toBe(DAILY_PRUNE_QUERY_LIMIT);

    expect(deliveriesQuery?.selectFields).toEqual([...WEBHOOK_DELIVERY_PRUNE_SELECT_FIELDS]);
    expect(deliveriesQuery?.limit).toBe(DAILY_PRUNE_QUERY_LIMIT);

    expect(idempotencyQuery?.selectFields).toEqual([]);
    expect(idempotencyQuery?.limit).toBe(DAILY_PRUNE_QUERY_LIMIT);
  });
});
