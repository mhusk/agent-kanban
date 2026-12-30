import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { CardSchema, type Card } from '@agent-kanban/shared';
import { describe, expect, it } from 'vitest';
import { completeCardHandler } from '../handlers/cards.js';
import {
  addCardLinkHandler,
  addChecklistItemHandler,
  createChecklistHandler,
  deleteCardLinkHandler,
  deleteChecklistItemHandler,
  reorderChecklistItemsHandler,
  updateChecklistItemHandler,
} from '../handlers/checklists.js';
import { createCardCommentHandler } from '../handlers/comments.js';
import { AppError } from '../lib/errors.js';
import { listMcpTools } from '../mcp/mcpToolsFixture.js';
import { toMcpAgentAuth } from '../mcp/server.js';
import {
  MAX_IDEMPOTENCY_KEY_LENGTH,
  buildIdempotencyDocId,
  runIdempotentTransaction,
} from '../services/idempotency.js';
import type { AuthContext } from '../types/express.js';

type DocData = Record<string, unknown>;

interface FakeDocRef {
  path: string;
  id: string;
  get: () => Promise<{ exists: boolean; id: string; data: () => DocData | undefined }>;
  collection: (name: string) => FakeCollectionRef;
}

interface FakeCollectionRef {
  path: string;
  doc: (id: string) => FakeDocRef;
  get: () => Promise<{ size: number; docs: Array<{ id: string; data: () => DocData }> }>;
  where: (
    field: string,
    op: string,
    value: unknown,
  ) => {
    get: () => Promise<{ size: number; docs: Array<{ id: string; data: () => DocData }> }>;
  };
}

function createFakeFirestore(seed: Record<string, DocData> = {}) {
  const store = new Map<string, DocData>();
  for (const [docPath, data] of Object.entries(seed)) {
    store.set(docPath, structuredClone(data));
  }

  const makeSnap = (docPath: string, id: string) => {
    const raw = store.get(docPath);
    return {
      exists: raw !== undefined,
      id,
      data: () => (raw !== undefined ? structuredClone(raw) : undefined),
    };
  };

  const docsInCollection = (colPath: string) => {
    const prefix = `${colPath}/`;
    const docs: Array<{ id: string; data: () => DocData }> = [];
    for (const [docPath, data] of store.entries()) {
      if (!docPath.startsWith(prefix)) {
        continue;
      }
      const rest = docPath.slice(prefix.length);
      if (rest.includes('/')) {
        continue;
      }
      docs.push({ id: rest, data: () => structuredClone(data) });
    }
    return docs;
  };

  const makeDocRef = (colPath: string, id: string): FakeDocRef => {
    const docPath = `${colPath}/${id}`;
    return {
      path: docPath,
      id,
      get: async () => makeSnap(docPath, id),
      collection: (name: string) => makeColRef(`${docPath}/${name}`),
    };
  };

  const makeColRef = (colPath: string): FakeCollectionRef => ({
    path: colPath,
    doc: (id: string) => makeDocRef(colPath, id),
    get: async () => {
      const docs = docsInCollection(colPath);
      return { size: docs.length, docs };
    },
    where: (field: string, op: string, value: unknown) => ({
      get: async () => {
        const docs = docsInCollection(colPath).filter((doc) => {
          const data = doc.data();
          if (op === '==') {
            return data[field] === value;
          }
          if (op === 'in' && Array.isArray(value)) {
            return value.includes(data[field]);
          }
          return false;
        });
        return { size: docs.length, docs };
      },
    }),
  });

  const db = {
    collection: (name: string) => makeColRef(name),
    getAll: async (...refs: FakeDocRef[]) => refs.map((ref) => makeSnap(ref.path, ref.id)),
    runTransaction: async <T>(fn: (tx: Transaction) => Promise<T>): Promise<T> => {
      let wrote = false;
      const pending: Array<() => void> = [];
      const tx = {
        get: async (refOrCol: FakeDocRef | FakeCollectionRef) => {
          if (wrote) {
            throw new Error('Firestore transactions require all reads before writes');
          }
          return refOrCol.get();
        },
        set: (ref: FakeDocRef, data: DocData) => {
          wrote = true;
          const snapshot = structuredClone(data);
          pending.push(() => {
            store.set(ref.path, snapshot);
          });
        },
        update: (ref: FakeDocRef, patch: DocData) => {
          wrote = true;
          const snapshot = structuredClone(patch);
          pending.push(() => {
            const existing = store.get(ref.path);
            if (!existing) {
              throw new Error(`Missing document on update: ${ref.path}`);
            }
            store.set(ref.path, { ...existing, ...snapshot });
          });
        },
      };
      const result = await fn(tx as unknown as Transaction);
      for (const apply of pending) {
        apply();
      }
      return result;
    },
  };

  return {
    db: db as unknown as Firestore,
    store,
    docsInCollection,
  };
}

const alexAuth: AuthContext = {
  userId: 'user-alex',
  ownerUserId: 'user-alex',
  role: 'admin',
  actorType: 'human',
  displayName: 'Alex Rivera',
  handle: 'alex',
  email: 'alex@example.test',
  workosUserId: null,
};

const samAuth: AuthContext = {
  userId: 'user-sam',
  ownerUserId: 'user-sam',
  role: 'member',
  actorType: 'human',
  displayName: 'Sam Rivera',
  handle: 'sam',
  email: 'sam@example.test',
  workosUserId: null,
};

function makeCard(overrides: Partial<Card> & { id: string }): Card {
  return CardSchema.parse({
    title: 'Replace air filter',
    description: 'Check HVAC filter size before ordering.',
    status: 'todo',
    tags: ['home'],
    assignedUserIds: ['user-alex'],
    awareUserIds: ['user-sam'],
    visibleToUserIds: ['user-alex', 'user-sam'],
    priorityScore: 40,
    priorityReason: 'Seasonal maintenance',
    priorityEscalation: 'auto',
    due: '2026-05-03',
    dueFirm: true,
    dueHasTime: false,
    recurrence: null,
    links: [],
    linkedNoteIds: [],
    checklists: [],
    commentCount: 0,
    archived: false,
    enteredStatusAt: '2026-05-01T12:00:00.000Z',
    lastTouchedAt: '2026-05-01T12:00:00.000Z',
    createdBy: 'user-alex',
    createdAt: '2026-05-01T12:00:00.000Z',
    updatedAt: '2026-05-01T12:00:00.000Z',
    searchTokens: ['replace', 'air', 'filter'],
    trelloUrl: null,
    trelloShortLink: null,
    dueSoonNotifiedAt: null,
    overdueNotifiedAt: null,
    ...overrides,
  });
}

describe('Write idempotency and comment PublicCard presentation', () => {
  it('scopes buildIdempotencyDocId cleanly with and without resourceKey', () => {
    const legacy = buildIdempotencyDocId('cards.create', 'user-alex', 'key-1');
    const scopedA = buildIdempotencyDocId('cards.comments.create', 'user-alex', 'key-1', 'card-a');
    const scopedB = buildIdempotencyDocId('cards.comments.create', 'user-alex', 'key-1', 'card-b');
    const scopedSam = buildIdempotencyDocId('cards.comments.create', 'user-sam', 'key-1', 'card-a');
    const unscopedSameKey = buildIdempotencyDocId('cards.comments.create', 'user-alex', 'key-1');

    expect(legacy).toMatch(/^cards\.create_[a-f0-9]{64}$/);
    expect(scopedA).toMatch(/^cards\.comments\.create_[a-f0-9]{64}$/);
    expect(scopedA).not.toBe(scopedB);
    expect(scopedA).not.toBe(scopedSam);
    expect(scopedA).not.toBe(unscopedSameKey);
  });

  it('trims valid idempotency keys and rejects empty or oversized keys in runIdempotentTransaction', async () => {
    const { db } = createFakeFirestore();
    let runs = 0;
    const first = await runIdempotentTransaction(db, {
      scope: 'test.op',
      ownerUserId: 'user-alex',
      idempotencyKey: '  padded-key-1  ',
      now: new Date('2026-05-01T12:00:00.000Z'),
      execute: async () => {
        runs += 1;
        return { status: 201, body: { ok: true, run: runs } };
      },
    });
    const second = await runIdempotentTransaction(db, {
      scope: 'test.op',
      ownerUserId: 'user-alex',
      idempotencyKey: 'padded-key-1',
      now: new Date('2026-05-01T12:01:00.000Z'),
      execute: async () => {
        runs += 1;
        return { status: 201, body: { ok: true, run: runs } };
      },
    });

    expect(first).toEqual({ status: 201, body: { ok: true, run: 1 }, replayed: false });
    expect(second).toEqual({ status: 201, body: { ok: true, run: 1 }, replayed: true });
    expect(runs).toBe(1);

    await expect(
      runIdempotentTransaction(db, {
        scope: 'test.op',
        ownerUserId: 'user-alex',
        idempotencyKey: '   ',
        execute: async () => ({ status: 200, body: {} }),
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });

    await expect(
      runIdempotentTransaction(db, {
        scope: 'test.op',
        ownerUserId: 'user-alex',
        idempotencyKey: 'x'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1),
        execute: async () => ({ status: 200, body: {} }),
      }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });
  });

  it('stamps agentName on comments, returns PublicCard, and isolates idempotency replays per card and owner', async () => {
    const cardA = makeCard({
      id: 'card-a',
      linkedNoteIds: ['note-visible', 'note-hidden'],
    });
    const cardB = makeCard({ id: 'card-b' });
    const { db, docsInCollection } = createFakeFirestore({
      'cards/card-a': cardA,
      'cards/card-b': cardB,
      'notes/note-visible': { visibleToUserIds: ['user-alex', 'user-sam'] },
      'notes/note-hidden': { visibleToUserIds: ['user-other'] },
    });

    const fixedNow = () => new Date('2026-05-01T12:00:00.000Z');
    const deps = { db, now: fixedNow, householdTimezone: 'UTC' };
    const agentCaller = toMcpAgentAuth(alexAuth, undefined, 'Comment Bot');

    const first = await createCardCommentHandler(
      agentCaller,
      'card-a',
      { text: 'Checked inventory' },
      { ...deps, idempotencyKey: 'cmt-key-1' },
    );
    expect(first.replayed).toBe(false);
    expect(first.status).toBe(201);
    expect(first.body.comment.agentName).toBe('Comment Bot');
    expect(first.body.comment.actorType).toBe('agent');
    expect('searchTokens' in first.body.card).toBe(false);
    expect(first.body.card.linkedNoteIds).toEqual(['note-visible']);
    expect(first.body.card.priorityBaseScore).toBe(40);
    expect(first.body.card.priorityScore).toBe(100);
    expect(first.body.card.priorityEscalationReason).toContain('Firm due in 2 days');
    expect(first.body.card.attention).toBeDefined();
    expect(first.body.card.commentCount).toBe(1);

    // Retry on same card with same key replays exact comment & card without duplicate writes.
    const replay = await createCardCommentHandler(
      agentCaller,
      'card-a',
      { text: 'Checked inventory' },
      { ...deps, idempotencyKey: '  cmt-key-1  ' },
    );
    expect(replay.replayed).toBe(true);
    expect(replay.body.comment.id).toBe(first.body.comment.id);
    expect(replay.body.card.commentCount).toBe(1);
    expect(docsInCollection('cards/card-a/comments')).toHaveLength(1);
    expect(docsInCollection('activity')).toHaveLength(1);
    // Agent writes suppress events.
    expect(docsInCollection('events')).toHaveLength(0);

    // Same key on a different card creates a separate comment (no cross-card replay).
    const otherCard = await createCardCommentHandler(
      agentCaller,
      'card-b',
      { text: 'Second card note' },
      { ...deps, idempotencyKey: 'cmt-key-1' },
    );
    expect(otherCard.replayed).toBe(false);
    expect(otherCard.body.comment.id).not.toBe(first.body.comment.id);
    expect(otherCard.body.comment.cardId).toBe('card-b');
    expect(docsInCollection('cards/card-b/comments')).toHaveLength(1);

    // Same key by a different owner creates a separate comment (no cross-owner replay).
    const samComment = await createCardCommentHandler(
      samAuth,
      'card-a',
      { text: 'Sam follow-up note' },
      { ...deps, idempotencyKey: 'cmt-key-1' },
    );
    expect(samComment.replayed).toBe(false);
    expect(samComment.body.comment.id).not.toBe(first.body.comment.id);
    expect(docsInCollection('cards/card-a/comments')).toHaveLength(2);
    expect(docsInCollection('events')).toHaveLength(1);
  });

  it('replays checklist, item, link, and recurring complete writes safely with idempotencyKey', async () => {
    const recurringCard = makeCard({
      id: 'card-rec',
      due: '2026-05-03',
      dueHasTime: false,
      recurrence: {
        type: 'interval_after_completion',
        every: 7,
        unit: 'days',
      },
    });
    const { db } = createFakeFirestore({
      'cards/card-rec': recurringCard,
    });

    let tick = 0;
    const nowFn = () => {
      tick += 1;
      return new Date(Date.parse('2026-05-01T12:00:00.000Z') + tick * 1000);
    };
    const baseDeps = { db, now: nowFn, householdTimezone: 'UTC' };
    const agentCaller = toMcpAgentAuth(alexAuth, undefined, 'Checklist Bot');

    // create_checklist
    const chk1 = await createChecklistHandler(
      agentCaller,
      'card-rec',
      { title: 'Steps', ifUpdatedAt: recurringCard.updatedAt },
      { ...baseDeps, idempotencyKey: 'chk-create-1' },
    );
    const chk2 = await createChecklistHandler(
      agentCaller,
      'card-rec',
      { title: 'Steps', ifUpdatedAt: recurringCard.updatedAt },
      { ...baseDeps, idempotencyKey: 'chk-create-1' },
    );
    expect(chk1.replayed).toBe(false);
    expect(chk2.replayed).toBe(true);
    expect(chk2.body.checklist.id).toBe(chk1.body.checklist.id);
    expect(chk2.body.card.checklists).toHaveLength(1);

    const checklistId = chk1.body.checklist.id;

    // add_item
    const item1 = await addChecklistItemHandler(
      agentCaller,
      'card-rec',
      checklistId,
      { text: 'Check filter frame', ifUpdatedAt: chk1.body.card.updatedAt },
      { ...baseDeps, idempotencyKey: 'chk-item-add-1' },
    );
    const item2 = await addChecklistItemHandler(
      agentCaller,
      'card-rec',
      checklistId,
      { text: 'Check filter frame', ifUpdatedAt: chk1.body.card.updatedAt },
      { ...baseDeps, idempotencyKey: 'chk-item-add-1' },
    );
    expect(item1.replayed).toBe(false);
    expect(item2.replayed).toBe(true);
    expect(item2.body.item.id).toBe(item1.body.item.id);
    expect(item2.body.card.checklists[0]?.items).toHaveLength(1);

    const itemId = item1.body.item.id;

    // update_item
    const upd1 = await updateChecklistItemHandler(
      agentCaller,
      'card-rec',
      checklistId,
      itemId,
      { checked: true, ifUpdatedAt: item1.body.card.updatedAt },
      { ...baseDeps, idempotencyKey: 'chk-item-upd-1' },
    );
    const upd2 = await updateChecklistItemHandler(
      agentCaller,
      'card-rec',
      checklistId,
      itemId,
      { checked: true, ifUpdatedAt: item1.body.card.updatedAt },
      { ...baseDeps, idempotencyKey: 'chk-item-upd-1' },
    );
    expect(upd1.replayed).toBe(false);
    expect(upd2.replayed).toBe(true);
    expect(upd2.body.item.checked).toBe(true);
    expect(upd2.body.card.updatedAt).toBe(upd1.body.card.updatedAt);

    // add_link
    const link1 = await addCardLinkHandler(
      agentCaller,
      'card-rec',
      {
        url: 'https://example.test/manual',
        label: 'Filter Manual',
        ifUpdatedAt: upd1.body.card.updatedAt,
      },
      { ...baseDeps, idempotencyKey: 'link-add-1' },
    );
    const link2 = await addCardLinkHandler(
      agentCaller,
      'card-rec',
      {
        url: 'https://example.test/manual',
        label: 'Filter Manual',
        ifUpdatedAt: upd1.body.card.updatedAt,
      },
      { ...baseDeps, idempotencyKey: 'link-add-1' },
    );
    expect(link1.replayed).toBe(false);
    expect(link2.replayed).toBe(true);
    expect(link2.body.link.id).toBe(link1.body.link.id);
    expect(link2.body.card.links).toHaveLength(1);

    // delete_link
    const delLink1 = await deleteCardLinkHandler(
      agentCaller,
      'card-rec',
      link1.body.link.id,
      { ifUpdatedAt: link1.body.card.updatedAt },
      { ...baseDeps, idempotencyKey: 'link-del-1' },
    );
    const delLink2 = await deleteCardLinkHandler(
      agentCaller,
      'card-rec',
      link1.body.link.id,
      { ifUpdatedAt: link1.body.card.updatedAt },
      { ...baseDeps, idempotencyKey: 'link-del-1' },
    );
    expect(delLink1.replayed).toBe(false);
    expect(delLink2.replayed).toBe(true);
    expect(delLink2.body.card.links).toHaveLength(0);

    // delete_item
    const delItem1 = await deleteChecklistItemHandler(
      agentCaller,
      'card-rec',
      checklistId,
      itemId,
      { ifUpdatedAt: delLink1.body.card.updatedAt },
      { ...baseDeps, idempotencyKey: 'chk-item-del-1' },
    );
    const delItem2 = await deleteChecklistItemHandler(
      agentCaller,
      'card-rec',
      checklistId,
      itemId,
      { ifUpdatedAt: delLink1.body.card.updatedAt },
      { ...baseDeps, idempotencyKey: 'chk-item-del-1' },
    );
    expect(delItem1.replayed).toBe(false);
    expect(delItem2.replayed).toBe(true);
    expect(delItem2.body.card.checklists[0]?.items).toHaveLength(0);

    // complete_card on recurring card advances recurrence only once on retry.
    const comp1 = await completeCardHandler(
      agentCaller,
      'card-rec',
      { ifUpdatedAt: delItem1.body.card.updatedAt },
      { ...baseDeps, idempotencyKey: 'complete-rec-1' },
    );
    const comp2 = await completeCardHandler(
      agentCaller,
      'card-rec',
      { ifUpdatedAt: delItem1.body.card.updatedAt },
      { ...baseDeps, idempotencyKey: 'complete-rec-1' },
    );
    expect(comp1.replayed).toBe(false);
    expect(comp1.body.recurringReset).toBe(true);
    expect(comp2.replayed).toBe(true);
    expect(comp2.body.recurringReset).toBe(true);
    expect(comp2.body.card.due).toBe(comp1.body.card.due);
    expect(comp2.body.card.lastCompletedAt).toBe(comp1.body.card.lastCompletedAt);
    expect('searchTokens' in comp1.body.card).toBe(false);
  });

  it('rejects empty idempotencyKey via createCardCommentHandler with AppError', async () => {
    const card = makeCard({ id: 'card-err' });
    const { db } = createFakeFirestore({ 'cards/card-err': card });
    await expect(
      createCardCommentHandler(
        alexAuth,
        'card-err',
        { text: 'Should fail validation' },
        { db, idempotencyKey: '' },
      ),
    ).rejects.toThrow(AppError);
  });

  it('exposes standalone bounded idempotencyKey schemas on all target MCP tools without $ref aliasing', async () => {
    const tools = await listMcpTools();
    const targetNames = [
      'create_card',
      'complete_card',
      'bulk_update_priorities',
      'bulk_update_cards',
      'bulk_complete_cards',
      'add_comment',
      'manage_checklist',
      'toggle_checklist_item',
      'manage_link',
      'create_note',
    ];
    for (const name of targetNames) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool, `tool ${name} exists`).toBeDefined();
      const props = (tool?.inputSchema as { properties?: Record<string, Record<string, unknown>> })
        ?.properties;
      expect(props?.idempotencyKey, `${name}.idempotencyKey schema`).toMatchObject({
        type: 'string',
        minLength: 1,
        maxLength: MAX_IDEMPOTENCY_KEY_LENGTH,
      });
      expect(props?.idempotencyKey?.$ref).toBeUndefined();
    }
  });

  it('positions checklist items on add, reorders items, replays idempotently, and validates errors', async () => {
    const card = makeCard({
      id: 'card-pos',
      checklists: [
        {
          id: 'chk-1',
          title: 'Monthly maintenance',
          items: [
            { id: 'item-1', text: 'Disposal', checked: false, declined: false, due: null },
            { id: 'item-2', text: 'Shower', checked: false, declined: false, due: null },
          ],
        },
      ],
    });
    const { db } = createFakeFirestore({ 'cards/card-pos': card });

    let tick = 0;
    const nowFn = () => {
      tick += 1;
      return new Date(Date.parse('2026-05-01T12:00:00.000Z') + tick * 1000);
    };
    const baseDeps = { db, now: nowFn, householdTimezone: 'UTC' };
    const agentCaller = toMcpAgentAuth(alexAuth, undefined, 'Checklist Bot');

    // Insert at position 0 (with idempotent replay)
    const addTop1 = await addChecklistItemHandler(
      agentCaller,
      'card-pos',
      'chk-1',
      { text: 'Check breakers', position: 0 },
      { ...baseDeps, idempotencyKey: 'pos-top-1' },
    );
    const addTop2 = await addChecklistItemHandler(
      agentCaller,
      'card-pos',
      'chk-1',
      { text: 'Check breakers', position: 0 },
      { ...baseDeps, idempotencyKey: 'pos-top-1' },
    );
    expect(addTop1.replayed).toBe(false);
    expect(addTop2.replayed).toBe(true);
    expect(addTop2.body.item.id).toBe(addTop1.body.item.id);
    expect(addTop2.body.card.checklists[0]?.items.map((item) => item.text)).toEqual([
      'Check breakers',
      'Disposal',
      'Shower',
    ]);

    // Insert afterItemId
    const addAfter = await addChecklistItemHandler(
      agentCaller,
      'card-pos',
      'chk-1',
      { text: 'Run washer clean cycle', afterItemId: 'item-1' },
      baseDeps,
    );
    expect(addAfter.body.card.checklists[0]?.items.map((item) => item.text)).toEqual([
      'Check breakers',
      'Disposal',
      'Run washer clean cycle',
      'Shower',
    ]);

    // Insert beforeItemId
    const addBefore = await addChecklistItemHandler(
      agentCaller,
      'card-pos',
      'chk-1',
      { text: 'Test GFCI', beforeItemId: 'item-2' },
      baseDeps,
    );
    expect(addBefore.body.card.checklists[0]?.items.map((item) => item.text)).toEqual([
      'Check breakers',
      'Disposal',
      'Run washer clean cycle',
      'Test GFCI',
      'Shower',
    ]);

    const currentIds = addBefore.body.card.checklists[0]!.items.map((item) => item.id);
    const topId = addTop1.body.item.id;
    const afterId = addAfter.body.item.id;
    const beforeId = addBefore.body.item.id;

    // Full itemIds permutation + idempotent replay
    const reorderedIds = ['item-2', beforeId, afterId, 'item-1', topId];
    const reorder1 = await reorderChecklistItemsHandler(
      agentCaller,
      'card-pos',
      'chk-1',
      { itemIds: reorderedIds },
      { ...baseDeps, idempotencyKey: 'reorder-full-1' },
    );
    const reorder2 = await reorderChecklistItemsHandler(
      agentCaller,
      'card-pos',
      'chk-1',
      { itemIds: reorderedIds },
      { ...baseDeps, idempotencyKey: 'reorder-full-1' },
    );
    expect(reorder1.replayed).toBe(false);
    expect(reorder2.replayed).toBe(true);
    expect(reorder2.body.checklist.items.map((item) => item.id)).toEqual(reorderedIds);

    // Single-item move by position (move topId from last index to 0)
    const movePos = await reorderChecklistItemsHandler(
      agentCaller,
      'card-pos',
      'chk-1',
      { itemId: topId, position: 0 },
      baseDeps,
    );
    expect(movePos.body.checklist.items.map((item) => item.id)).toEqual([
      topId,
      'item-2',
      beforeId,
      afterId,
      'item-1',
    ]);

    // Single-item move afterItemId
    const moveAfter = await reorderChecklistItemsHandler(
      agentCaller,
      'card-pos',
      'chk-1',
      { itemId: 'item-1', afterItemId: topId },
      baseDeps,
    );
    expect(moveAfter.body.checklist.items.map((item) => item.id)).toEqual([
      topId,
      'item-1',
      'item-2',
      beforeId,
      afterId,
    ]);

    // Single-item move beforeItemId
    const moveBefore = await reorderChecklistItemsHandler(
      agentCaller,
      'card-pos',
      'chk-1',
      { itemId: afterId, beforeItemId: 'item-2' },
      baseDeps,
    );
    expect(moveBefore.body.checklist.items.map((item) => item.id)).toEqual([
      topId,
      'item-1',
      afterId,
      'item-2',
      beforeId,
    ]);

    // Duplicate itemIds -> 400 VALIDATION_ERROR
    await expect(
      reorderChecklistItemsHandler(
        agentCaller,
        'card-pos',
        'chk-1',
        { itemIds: [topId, topId, 'item-1', afterId, 'item-2'] },
        baseDeps,
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });

    // Unknown and missing itemIds -> 400 VALIDATION_ERROR
    await expect(
      reorderChecklistItemsHandler(
        agentCaller,
        'card-pos',
        'chk-1',
        { itemIds: ['unknown-id', ...currentIds.slice(1)] },
        baseDeps,
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });

    await expect(
      reorderChecklistItemsHandler(
        agentCaller,
        'card-pos',
        'chk-1',
        { itemIds: currentIds.slice(0, -1) },
        baseDeps,
      ),
    ).rejects.toMatchObject({ statusCode: 400, code: 'VALIDATION_ERROR' });

    // Missing anchor item on add / reorder -> 404 CHECKLIST_ITEM_NOT_FOUND
    await expect(
      addChecklistItemHandler(
        agentCaller,
        'card-pos',
        'chk-1',
        { text: 'Missing anchor', afterItemId: 'missing-item' },
        baseDeps,
      ),
    ).rejects.toMatchObject({ statusCode: 404, code: 'CHECKLIST_ITEM_NOT_FOUND' });

    await expect(
      reorderChecklistItemsHandler(
        agentCaller,
        'card-pos',
        'chk-1',
        { itemId: 'item-1', beforeItemId: 'missing-item' },
        baseDeps,
      ),
    ).rejects.toMatchObject({ statusCode: 404, code: 'CHECKLIST_ITEM_NOT_FOUND' });

    await expect(
      reorderChecklistItemsHandler(
        agentCaller,
        'card-pos',
        'chk-1',
        { itemId: 'missing-item', position: 0 },
        baseDeps,
      ),
    ).rejects.toMatchObject({ statusCode: 404, code: 'CHECKLIST_ITEM_NOT_FOUND' });
  });
});
