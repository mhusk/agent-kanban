import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CardSchema,
  HouseholdNoteSchema,
  type Card,
  type HouseholdNote,
} from '@agent-kanban/shared';
import type { CollectionReference, Firestore, Transaction } from 'firebase-admin/firestore';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../lib/errors.js';
import {
  assertCardVisible,
  assertNoteVisible,
  loadVisibleCard,
  loadVisibleCardInTransaction,
  visibleCardsQuery,
  visibleCollectionQuery,
  visibleNotesQuery,
} from '../lib/visibility.js';

const SRC_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REPO_API_SRC = SRC_ROOT.replace(/\\/g, '/');

const RAW_VISIBILITY_WHERE = /\.where\(\s*['"]visibleToUserIds['"]\s*,\s*['"]array-contains['"]/;
const RAW_CARDS_WHERE = /\.collection\(\s*['"]cards['"]\s*\)\s*\.where\(/;

const HANDLER_RAW_CARDS_WHERE_ALLOWLIST = new Set([
  // Trello lookup queries by shortLink/URL prefix, then filters visibleToUserIds in memory.
  'handlers/cards/trello.ts',
]);

function walkTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__') {
        continue;
      }
      results.push(...walkTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

function makeCard(overrides: Partial<Card> = {}): Card {
  return CardSchema.parse({
    id: 'card-1',
    title: 'Sample card',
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
    enteredStatusAt: '2026-01-01T00:00:00.000Z',
    lastTouchedAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    searchTokens: ['sample', 'card'],
    trelloUrl: null,
    trelloShortLink: null,
    dueSoonNotifiedAt: null,
    overdueNotifiedAt: null,
    ...overrides,
  });
}

function makeNote(overrides: Partial<HouseholdNote> = {}): HouseholdNote {
  return HouseholdNoteSchema.parse({
    id: 'note-1',
    title: 'Sample note',
    body: 'Body text',
    tags: [],
    linkedNoteIds: [],
    linkedCardIds: [],
    assignedUserIds: ['user-alex'],
    awareUserIds: [],
    visibleToUserIds: ['user-alex'],
    archived: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    createdBy: { actorType: 'human', actorId: 'user-alex' },
    updatedBy: { actorType: 'human', actorId: 'user-alex' },
    searchTokens: ['sample', 'note'],
    ...overrides,
  });
}

function makeFakeDb(stored: Record<string, Record<string, unknown>>) {
  const whereCalls: Array<{ collection: string; args: unknown[] }> = [];
  const docRefFor = (collection: string, id: string) => {
    const snap = () => {
      const data = stored[`${collection}/${id}`];
      return {
        id,
        exists: data !== undefined,
        data: () => data,
      };
    };
    return {
      id,
      get: vi.fn(async () => snap()),
      __snap: snap,
    };
  };
  const db = {
    collection: (name: string) => ({
      where: (...args: unknown[]) => {
        whereCalls.push({ collection: name, args });
        return { collection: name, args };
      },
      doc: (id: string) => docRefFor(name, id),
    }),
  } as unknown as Firestore;

  const tx = {
    get: vi.fn(async (ref: { __snap: () => unknown }) => ref.__snap()),
  } as unknown as Transaction;

  return { db, tx, whereCalls };
}

describe('visibility helpers', () => {
  it('enforces card visibility with 404 for missing or unauthorized cards', () => {
    const card = makeCard({ visibleToUserIds: ['user-alex'] });
    expect(assertCardVisible(card, 'user-alex')).toBe(card);

    expect(() => assertCardVisible(null, 'user-alex')).toThrow(AppError);
    try {
      assertCardVisible(card, 'user-sam');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).statusCode).toBe(404);
      expect((error as AppError).code).toBe('CARD_NOT_FOUND');
    }
  });

  it('enforces note visibility with 404 for missing or unauthorized notes', () => {
    const note = makeNote({ visibleToUserIds: ['user-alex'] });
    expect(assertNoteVisible(note, 'user-alex')).toBe(note);

    expect(() => assertNoteVisible(null, 'user-alex')).toThrow(AppError);
    try {
      assertNoteVisible(note, 'user-sam');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).statusCode).toBe(404);
      expect((error as AppError).code).toBe('NOTE_NOT_FOUND');
    }
  });

  it('applies visibleToUserIds array-contains filters via query helpers', () => {
    const { db, whereCalls } = makeFakeDb({});
    const col = db.collection('events') as CollectionReference;

    visibleCollectionQuery(col, 'user-alex');
    visibleCardsQuery(db, 'user-alex');
    visibleNotesQuery(db, 'user-sam');

    expect(whereCalls).toEqual([
      { collection: 'events', args: ['visibleToUserIds', 'array-contains', 'user-alex'] },
      { collection: 'cards', args: ['visibleToUserIds', 'array-contains', 'user-alex'] },
      { collection: 'notes', args: ['visibleToUserIds', 'array-contains', 'user-sam'] },
    ]);
  });

  it('loads one visible card and rejects missing or unauthorized docs with 404', async () => {
    const card = makeCard({ id: 'card-1', visibleToUserIds: ['user-alex'] });
    const { db } = makeFakeDb({ 'cards/card-1': card });

    const loaded = await loadVisibleCard(db, 'user-alex', 'card-1');
    expect(loaded.card.id).toBe('card-1');
    expect(loaded.snap.exists).toBe(true);
    expect(loaded.cardRef.id).toBe('card-1');

    await expect(loadVisibleCard(db, 'user-alex', 'missing')).rejects.toMatchObject({
      statusCode: 404,
      code: 'CARD_NOT_FOUND',
    });
    await expect(loadVisibleCard(db, 'user-sam', 'card-1')).rejects.toMatchObject({
      statusCode: 404,
      code: 'CARD_NOT_FOUND',
    });
  });

  it('loads one visible card inside a transaction and rejects missing or unauthorized docs', async () => {
    const card = makeCard({ id: 'card-2', visibleToUserIds: ['user-alex'] });
    const { db, tx } = makeFakeDb({ 'cards/card-2': card });

    const loaded = await loadVisibleCardInTransaction(tx, db, 'user-alex', 'card-2');
    expect(loaded.card.id).toBe('card-2');

    await expect(
      loadVisibleCardInTransaction(tx, db, 'user-alex', 'missing'),
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'CARD_NOT_FOUND',
    });
    await expect(loadVisibleCardInTransaction(tx, db, 'user-sam', 'card-2')).rejects.toMatchObject({
      statusCode: 404,
      code: 'CARD_NOT_FOUND',
    });
  });
});

describe('visibility source guard', () => {
  it('keeps raw visibleToUserIds array-contains filters inside lib/visibility.ts', () => {
    const offenders: string[] = [];
    for (const fullPath of walkTsFiles(SRC_ROOT)) {
      const rel = path.relative(REPO_API_SRC, fullPath).replace(/\\/g, '/');
      if (rel === 'lib/visibility.ts') {
        continue;
      }
      const contents = fs.readFileSync(fullPath, 'utf8');
      if (RAW_VISIBILITY_WHERE.test(contents)) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('forbids raw db.collection("cards").where(...) in handlers outside the allowlist', () => {
    const offenders: string[] = [];
    const handlersDir = path.join(SRC_ROOT, 'handlers');
    for (const fullPath of walkTsFiles(handlersDir)) {
      const rel = path.relative(REPO_API_SRC, fullPath).replace(/\\/g, '/');
      if (HANDLER_RAW_CARDS_WHERE_ALLOWLIST.has(rel)) {
        continue;
      }
      const contents = fs.readFileSync(fullPath, 'utf8');
      if (RAW_CARDS_WHERE.test(contents)) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });
});
