import crypto from 'node:crypto';
import type { Firestore, Transaction } from 'firebase-admin/firestore';
import {
  AddCardLinkInputSchema,
  CardMutationMetaInputSchema,
  CardSchema,
  CreateCardChecklistInputSchema,
  CreateChecklistItemInputSchema,
  EntityIdSchema,
  ReorderChecklistItemsInputSchema,
  UpdateChecklistInputSchema,
  UpdateChecklistItemInputSchema,
  applyChecklistDueRollup,
  buildSearchTokens,
  resolveChecklistItemMarks,
  type ActivityAction,
  type Card,
  type Checklist,
  type ChecklistItem,
  type FieldDiff,
  type LinkAttachment,
  type PublicCard,
} from '@agent-kanban/shared';
import { getConfig } from '../config.js';
import { AppError, parseWithSchema } from '../lib/errors.js';
import { getDb } from '../lib/firebase.js';
import { loadVisibleCardInTransaction } from '../lib/visibility.js';
import { buildActivityEntry, writeActivityInTransaction } from '../services/activity.js';
import { writeEventInTransaction } from '../services/events.js';
import {
  runIdempotentTransaction,
  type IdempotentTransactionResult,
} from '../services/idempotency.js';
import { visibleEntityIds } from '../services/noteLinks.js';
import type { AuthContext } from '../types/express.js';
import {
  nextMonotonicIso,
  presentPublicCard,
  toPublicCard,
  type IdempotentHandlerDeps,
} from './cards.js';

function nextCardFromChecklists(existing: Card, nextChecklists: Checklist[], nowIso: string): Card {
  const rolled = applyChecklistDueRollup(
    existing.checklists,
    nextChecklists,
    existing.due,
    existing.dueHasTime,
    { dueFirm: existing.dueFirm },
  );
  const dueChanged = rolled.due !== existing.due || rolled.dueHasTime !== existing.dueHasTime;
  return {
    ...existing,
    checklists: nextChecklists,
    due: rolled.due,
    dueHasTime: rolled.dueHasTime,
    dueSoonNotifiedAt: dueChanged ? null : existing.dueSoonNotifiedAt,
    overdueNotifiedAt: dueChanged ? null : existing.overdueNotifiedAt,
    priorityEscalatedNotifiedAt: dueChanged ? null : existing.priorityEscalatedNotifiedAt,
    lastTouchedAt: nowIso,
    updatedAt: nowIso,
    searchTokens: buildSearchTokens({
      title: existing.title,
      description: existing.description,
      checklists: nextChecklists,
    }),
  };
}

function resolveStoredMarks(
  previous: { checked: boolean; declined: boolean },
  patch: { checked?: boolean; declined?: boolean },
): { checked: boolean; declined: boolean } {
  return resolveChecklistItemMarks(previous, {
    ...(patch.checked !== undefined ? { checked: patch.checked } : {}),
    ...(patch.declined !== undefined ? { declined: patch.declined } : {}),
  });
}

function checklistDueDiff(existing: Card, next: Card): Record<string, FieldDiff> {
  if (next.due === existing.due && next.dueHasTime === existing.dueHasTime) {
    return {};
  }
  return {
    due: { from: existing.due, to: next.due },
  };
}

interface CardMutationResult<TExtra> {
  card: PublicCard;
  extra: TExtra;
}

export async function mutateCardInTransaction<TExtra>(
  db: Firestore,
  auth: AuthContext,
  cardId: string,
  ifUpdatedAt: string | undefined,
  note: string | undefined,
  getNow: () => Date,
  apply: (
    existing: Card,
    nowIso: string,
  ) => {
    nextCard: Card;
    action: ActivityAction;
    diff: Record<string, FieldDiff>;
    extra: TExtra;
  },
): Promise<CardMutationResult<TExtra>> {
  const raw = await db.runTransaction(async (tx: Transaction) => {
    const { cardRef, card: existing } = await loadVisibleCardInTransaction(
      tx,
      db,
      auth.ownerUserId,
      cardId,
    );

    if (ifUpdatedAt !== undefined && ifUpdatedAt !== existing.updatedAt) {
      throw new AppError(409, 'CONFLICT', 'Card was modified concurrently', {
        expectedUpdatedAt: ifUpdatedAt,
        actualUpdatedAt: existing.updatedAt,
      });
    }

    const nowIso = nextMonotonicIso(existing.updatedAt, getNow());
    const { nextCard, action, diff, extra } = apply(existing, nowIso);
    const validatedCard = CardSchema.parse(nextCard);

    const activity = buildActivityEntry({
      cardId: validatedCard.id,
      visibleToUserIds: validatedCard.visibleToUserIds,
      auth,
      action,
      diff,
      note: note ?? null,
      createdAt: nowIso,
    });

    tx.set(cardRef, validatedCard);
    writeActivityInTransaction(tx, db, activity);
    writeEventInTransaction(tx, db, {
      type: 'card.updated',
      card: validatedCard,
      auth,
      payload: {
        action,
        diff,
      },
      note: note ?? null,
      createdAt: nowIso,
    });

    return {
      card: validatedCard,
      extra,
    };
  });

  return {
    card: await presentPublicCard(db, auth.ownerUserId, raw.card),
    extra: raw.extra,
  };
}

interface IdempotentCardMutationParams<TExtra, TBody> {
  db: Firestore;
  auth: AuthContext;
  cardId: string;
  scope: string;
  resourceKey: string;
  idempotencyKey?: string;
  status: number;
  ifUpdatedAt: string | undefined;
  note: string | undefined;
  getNow: () => Date;
  householdTimezone?: string;
  apply: (
    existing: Card,
    nowIso: string,
  ) => {
    nextCard: Card;
    action: ActivityAction;
    diff: Record<string, FieldDiff>;
    extra: TExtra;
  };
  toBody: (card: PublicCard, extra: TExtra) => TBody;
}

async function runIdempotentCardMutation<TExtra, TBody>(
  params: IdempotentCardMutationParams<TExtra, TBody>,
): Promise<IdempotentTransactionResult<TBody>> {
  const { db, auth, cardId, scope, resourceKey, idempotencyKey, status, ifUpdatedAt, note } =
    params;
  const timeZone = params.householdTimezone ?? getConfig().householdTimezone;
  const initialNow = params.getNow();

  return runIdempotentTransaction(db, {
    scope,
    resourceKey,
    ownerUserId: auth.ownerUserId,
    idempotencyKey,
    now: initialNow,
    execute: async (tx: Transaction) => {
      const { cardRef, card: existing } = await loadVisibleCardInTransaction(
        tx,
        db,
        auth.ownerUserId,
        cardId,
      );

      if (ifUpdatedAt !== undefined && ifUpdatedAt !== existing.updatedAt) {
        throw new AppError(409, 'CONFLICT', 'Card was modified concurrently', {
          expectedUpdatedAt: ifUpdatedAt,
          actualUpdatedAt: existing.updatedAt,
        });
      }

      const visibleNoteIds = await visibleEntityIds(
        db,
        auth.ownerUserId,
        'notes',
        existing.linkedNoteIds,
      );

      const txNow = params.getNow();
      const nowIso = nextMonotonicIso(existing.updatedAt, txNow);
      const { nextCard, action, diff, extra } = params.apply(existing, nowIso);
      const validatedCard = CardSchema.parse(nextCard);

      const activity = buildActivityEntry({
        cardId: validatedCard.id,
        visibleToUserIds: validatedCard.visibleToUserIds,
        auth,
        action,
        diff,
        note: note ?? null,
        createdAt: nowIso,
      });

      tx.set(cardRef, validatedCard);
      writeActivityInTransaction(tx, db, activity);
      writeEventInTransaction(tx, db, {
        type: 'card.updated',
        card: validatedCard,
        auth,
        payload: {
          action,
          diff,
        },
        note: note ?? null,
        timezone: timeZone,
        createdAt: nowIso,
      });

      const publicCard = toPublicCard(validatedCard, visibleNoteIds, { now: txNow, timeZone });
      return {
        status,
        body: params.toBody(publicCard, extra),
      };
    },
  });
}

export async function createChecklistHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: IdempotentHandlerDeps = {},
): Promise<IdempotentTransactionResult<{ card: PublicCard; checklist: Checklist }>> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(
    CreateCardChecklistInputSchema,
    rawInput,
    'Invalid checklist creation payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  return runIdempotentCardMutation({
    db,
    auth,
    cardId,
    scope: 'cards.checklists.create',
    resourceKey: cardId,
    idempotencyKey: deps.idempotencyKey,
    status: 201,
    ifUpdatedAt: input.ifUpdatedAt,
    note: input.note,
    getNow,
    householdTimezone: deps.householdTimezone,
    apply: (existing, nowIso) => {
      const newChecklist: Checklist = {
        id: `chk-${crypto.randomUUID()}`,
        title: input.title,
        items: input.items.map((item) => {
          const marks = resolveStoredMarks(
            { checked: false, declined: false },
            { checked: item.checked, declined: item.declined },
          );
          return {
            id: `chki-${crypto.randomUUID()}`,
            text: item.text,
            checked: marks.checked,
            declined: marks.declined,
            due: item.due ?? null,
          };
        }),
      };

      const nextChecklists = [...existing.checklists, newChecklist];
      const nextCard = nextCardFromChecklists(existing, nextChecklists, nowIso);

      return {
        nextCard,
        action: 'card.checklist_created',
        diff: {
          checklist: {
            from: null,
            to: newChecklist,
          },
          ...checklistDueDiff(existing, nextCard),
        },
        extra: newChecklist,
      };
    },
    toBody: (card, checklist) => ({ card, checklist }),
  });
}

export async function updateChecklistHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawChecklistId: unknown,
  rawInput: unknown,
  deps: IdempotentHandlerDeps = {},
): Promise<IdempotentTransactionResult<{ card: PublicCard; checklist: Checklist }>> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const checklistId = parseWithSchema(EntityIdSchema, rawChecklistId, 'Invalid checklist ID');
  const input = parseWithSchema(
    UpdateChecklistInputSchema,
    rawInput,
    'Invalid checklist update payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  return runIdempotentCardMutation({
    db,
    auth,
    cardId,
    scope: 'cards.checklists.update',
    resourceKey: `${cardId}\0${checklistId}`,
    idempotencyKey: deps.idempotencyKey,
    status: 200,
    ifUpdatedAt: input.ifUpdatedAt,
    note: input.note,
    getNow,
    householdTimezone: deps.householdTimezone,
    apply: (existing, nowIso) => {
      const index = existing.checklists.findIndex((chk) => chk.id === checklistId);
      if (index === -1) {
        throw new AppError(404, 'CHECKLIST_NOT_FOUND', 'Checklist not found');
      }

      const prevChecklist = existing.checklists[index]!;
      let nextItems: ChecklistItem[] = prevChecklist.items;

      if (input.items !== undefined) {
        const seenIds = new Set<string>();
        nextItems = input.items.map((item) => {
          const itemId = item.id ?? `chki-${crypto.randomUUID()}`;
          if (seenIds.has(itemId)) {
            throw new AppError(400, 'VALIDATION_ERROR', `Duplicate checklist item ID "${itemId}"`);
          }
          seenIds.add(itemId);
          const previous = prevChecklist.items.find((entry) => entry.id === itemId);
          const marks = resolveStoredMarks(
            {
              checked: previous?.checked ?? false,
              declined: previous?.declined ?? false,
            },
            { checked: item.checked, declined: item.declined },
          );
          return {
            id: itemId,
            text: item.text,
            checked: marks.checked,
            declined: marks.declined,
            due: item.due !== undefined ? item.due : (previous?.due ?? null),
          };
        });
      }

      const updatedChecklist: Checklist = {
        id: prevChecklist.id,
        title: input.title ?? prevChecklist.title,
        items: nextItems,
      };

      const nextChecklists = existing.checklists.map((chk, i) =>
        i === index ? updatedChecklist : chk,
      );
      const nextCard = nextCardFromChecklists(existing, nextChecklists, nowIso);

      return {
        nextCard,
        action: 'card.checklist_updated',
        diff: {
          checklist: {
            from: prevChecklist,
            to: updatedChecklist,
          },
          ...checklistDueDiff(existing, nextCard),
        },
        extra: updatedChecklist,
      };
    },
    toBody: (card, checklist) => ({ card, checklist }),
  });
}

export async function deleteChecklistHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawChecklistId: unknown,
  rawInput: unknown,
  deps: IdempotentHandlerDeps = {},
): Promise<IdempotentTransactionResult<{ card: PublicCard }>> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const checklistId = parseWithSchema(EntityIdSchema, rawChecklistId, 'Invalid checklist ID');
  const input = parseWithSchema(
    CardMutationMetaInputSchema,
    rawInput ?? {},
    'Invalid checklist deletion payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  return runIdempotentCardMutation({
    db,
    auth,
    cardId,
    scope: 'cards.checklists.delete',
    resourceKey: `${cardId}\0${checklistId}`,
    idempotencyKey: deps.idempotencyKey,
    status: 200,
    ifUpdatedAt: input.ifUpdatedAt,
    note: input.note,
    getNow,
    householdTimezone: deps.householdTimezone,
    apply: (existing, nowIso) => {
      const prevChecklist = existing.checklists.find((chk) => chk.id === checklistId);
      if (!prevChecklist) {
        throw new AppError(404, 'CHECKLIST_NOT_FOUND', 'Checklist not found');
      }

      const nextChecklists = existing.checklists.filter((chk) => chk.id !== checklistId);
      const nextCard = nextCardFromChecklists(existing, nextChecklists, nowIso);

      return {
        nextCard,
        action: 'card.checklist_deleted',
        diff: {
          checklist: {
            from: prevChecklist,
            to: null,
          },
          ...checklistDueDiff(existing, nextCard),
        },
        extra: null,
      };
    },
    toBody: (card) => ({ card }),
  });
}

function resolveInsertIndex(
  items: readonly ChecklistItem[],
  placement: { position?: number; afterItemId?: string; beforeItemId?: string },
): number {
  if (placement.position !== undefined) {
    return Math.min(placement.position, items.length);
  }
  if (placement.afterItemId !== undefined) {
    const index = items.findIndex((entry) => entry.id === placement.afterItemId);
    if (index === -1) {
      throw new AppError(404, 'CHECKLIST_ITEM_NOT_FOUND', 'Checklist item not found');
    }
    return index + 1;
  }
  if (placement.beforeItemId !== undefined) {
    const index = items.findIndex((entry) => entry.id === placement.beforeItemId);
    if (index === -1) {
      throw new AppError(404, 'CHECKLIST_ITEM_NOT_FOUND', 'Checklist item not found');
    }
    return index;
  }
  return items.length;
}

export async function addChecklistItemHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawChecklistId: unknown,
  rawInput: unknown,
  deps: IdempotentHandlerDeps = {},
): Promise<IdempotentTransactionResult<{ card: PublicCard; item: ChecklistItem }>> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const checklistId = parseWithSchema(EntityIdSchema, rawChecklistId, 'Invalid checklist ID');
  const input = parseWithSchema(
    CreateChecklistItemInputSchema,
    rawInput,
    'Invalid checklist item creation payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  return runIdempotentCardMutation({
    db,
    auth,
    cardId,
    scope: 'cards.checklists.items.add',
    resourceKey: `${cardId}\0${checklistId}`,
    idempotencyKey: deps.idempotencyKey,
    status: 201,
    ifUpdatedAt: input.ifUpdatedAt,
    note: input.note,
    getNow,
    householdTimezone: deps.householdTimezone,
    apply: (existing, nowIso) => {
      const index = existing.checklists.findIndex((chk) => chk.id === checklistId);
      if (index === -1) {
        throw new AppError(404, 'CHECKLIST_NOT_FOUND', 'Checklist not found');
      }

      const targetChecklist = existing.checklists[index]!;
      const marks = resolveStoredMarks(
        { checked: false, declined: false },
        { checked: input.checked, declined: input.declined },
      );
      const newItem: ChecklistItem = {
        id: `chki-${crypto.randomUUID()}`,
        text: input.text,
        checked: marks.checked,
        declined: marks.declined,
        due: input.due,
      };

      const insertAt = resolveInsertIndex(targetChecklist.items, {
        position: input.position,
        afterItemId: input.afterItemId,
        beforeItemId: input.beforeItemId,
      });
      const updatedChecklist: Checklist = {
        ...targetChecklist,
        items: [
          ...targetChecklist.items.slice(0, insertAt),
          newItem,
          ...targetChecklist.items.slice(insertAt),
        ],
      };

      const nextChecklists = existing.checklists.map((chk, i) =>
        i === index ? updatedChecklist : chk,
      );
      const nextCard = nextCardFromChecklists(existing, nextChecklists, nowIso);

      return {
        nextCard,
        action: 'card.checklist_item_added',
        diff: {
          checklistItem: {
            from: null,
            to: { checklistId, ...newItem },
          },
          ...checklistDueDiff(existing, nextCard),
        },
        extra: newItem,
      };
    },
    toBody: (card, item) => ({ card, item }),
  });
}

export async function reorderChecklistItemsHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawChecklistId: unknown,
  rawInput: unknown,
  deps: IdempotentHandlerDeps = {},
): Promise<IdempotentTransactionResult<{ card: PublicCard; checklist: Checklist }>> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const checklistId = parseWithSchema(EntityIdSchema, rawChecklistId, 'Invalid checklist ID');
  const input = parseWithSchema(
    ReorderChecklistItemsInputSchema,
    rawInput,
    'Invalid checklist reorder payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  return runIdempotentCardMutation({
    db,
    auth,
    cardId,
    scope: 'cards.checklists.items.reorder',
    resourceKey: `${cardId}\0${checklistId}`,
    idempotencyKey: deps.idempotencyKey,
    status: 200,
    ifUpdatedAt: input.ifUpdatedAt,
    note: input.note,
    getNow,
    householdTimezone: deps.householdTimezone,
    apply: (existing, nowIso) => {
      const checklistIndex = existing.checklists.findIndex((chk) => chk.id === checklistId);
      if (checklistIndex === -1) {
        throw new AppError(404, 'CHECKLIST_NOT_FOUND', 'Checklist not found');
      }

      const prevChecklist = existing.checklists[checklistIndex]!;
      let nextItems: ChecklistItem[];

      if (input.itemIds !== undefined) {
        const existingById = new Map(prevChecklist.items.map((item) => [item.id, item]));
        const seen = new Set<string>();
        const unknownItemIds: string[] = [];

        for (const id of input.itemIds) {
          if (seen.has(id)) {
            throw new AppError(400, 'VALIDATION_ERROR', `Duplicate checklist item ID "${id}"`);
          }
          seen.add(id);
          if (!existingById.has(id)) {
            unknownItemIds.push(id);
          }
        }

        const missingItemIds = prevChecklist.items
          .filter((item) => !seen.has(item.id))
          .map((item) => item.id);

        if (unknownItemIds.length > 0 || missingItemIds.length > 0) {
          throw new AppError(
            400,
            'VALIDATION_ERROR',
            'itemIds must be an exact permutation of existing checklist items',
            { unknownItemIds, missingItemIds },
          );
        }

        nextItems = input.itemIds.map((id) => existingById.get(id)!);
      } else {
        const sourceIndex = prevChecklist.items.findIndex((item) => item.id === input.itemId);
        if (sourceIndex === -1) {
          throw new AppError(404, 'CHECKLIST_ITEM_NOT_FOUND', 'Checklist item not found');
        }
        const movedItem = prevChecklist.items[sourceIndex]!;
        const remaining = prevChecklist.items.filter((_, i) => i !== sourceIndex);
        const insertAt = resolveInsertIndex(remaining, {
          position: input.position,
          afterItemId: input.afterItemId,
          beforeItemId: input.beforeItemId,
        });
        nextItems = [...remaining.slice(0, insertAt), movedItem, ...remaining.slice(insertAt)];
      }

      const updatedChecklist: Checklist = {
        ...prevChecklist,
        items: nextItems,
      };
      const nextChecklists = existing.checklists.map((chk, i) =>
        i === checklistIndex ? updatedChecklist : chk,
      );
      const nextCard = nextCardFromChecklists(existing, nextChecklists, nowIso);

      return {
        nextCard,
        action: 'card.checklist_updated',
        diff: {
          checklist: {
            from: prevChecklist,
            to: updatedChecklist,
          },
        },
        extra: updatedChecklist,
      };
    },
    toBody: (card, checklist) => ({ card, checklist }),
  });
}

export async function updateChecklistItemHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawChecklistId: unknown,
  rawItemId: unknown,
  rawInput: unknown,
  deps: IdempotentHandlerDeps = {},
): Promise<IdempotentTransactionResult<{ card: PublicCard; item: ChecklistItem }>> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const checklistId = parseWithSchema(EntityIdSchema, rawChecklistId, 'Invalid checklist ID');
  const itemId = parseWithSchema(EntityIdSchema, rawItemId, 'Invalid checklist item ID');
  const input = parseWithSchema(
    UpdateChecklistItemInputSchema,
    rawInput,
    'Invalid checklist item update payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  return runIdempotentCardMutation({
    db,
    auth,
    cardId,
    scope: 'cards.checklists.items.update',
    resourceKey: `${cardId}\0${checklistId}\0${itemId}`,
    idempotencyKey: deps.idempotencyKey,
    status: 200,
    ifUpdatedAt: input.ifUpdatedAt,
    note: input.note,
    getNow,
    householdTimezone: deps.householdTimezone,
    apply: (existing, nowIso) => {
      const checklistIndex = existing.checklists.findIndex((chk) => chk.id === checklistId);
      if (checklistIndex === -1) {
        throw new AppError(404, 'CHECKLIST_NOT_FOUND', 'Checklist not found');
      }

      const targetChecklist = existing.checklists[checklistIndex]!;
      const itemIndex = targetChecklist.items.findIndex((entry) => entry.id === itemId);
      if (itemIndex === -1) {
        throw new AppError(404, 'CHECKLIST_ITEM_NOT_FOUND', 'Checklist item not found');
      }

      const prevItem = targetChecklist.items[itemIndex]!;
      const marks = resolveStoredMarks(prevItem, {
        ...(input.checked !== undefined ? { checked: input.checked } : {}),
        ...(input.declined !== undefined ? { declined: input.declined } : {}),
      });
      const updatedItem: ChecklistItem = {
        id: prevItem.id,
        text: input.text ?? prevItem.text,
        checked: marks.checked,
        declined: marks.declined,
        due: input.due !== undefined ? input.due : prevItem.due,
      };

      const updatedChecklist: Checklist = {
        ...targetChecklist,
        items: targetChecklist.items.map((entry, i) => (i === itemIndex ? updatedItem : entry)),
      };

      const nextChecklists = existing.checklists.map((chk, i) =>
        i === checklistIndex ? updatedChecklist : chk,
      );
      const nextCard = nextCardFromChecklists(existing, nextChecklists, nowIso);

      return {
        nextCard,
        action: 'card.checklist_item_updated',
        diff: {
          checklistItem: {
            from: { checklistId, ...prevItem },
            to: { checklistId, ...updatedItem },
          },
          ...checklistDueDiff(existing, nextCard),
        },
        extra: updatedItem,
      };
    },
    toBody: (card, item) => ({ card, item }),
  });
}

export async function deleteChecklistItemHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawChecklistId: unknown,
  rawItemId: unknown,
  rawInput: unknown,
  deps: IdempotentHandlerDeps = {},
): Promise<IdempotentTransactionResult<{ card: PublicCard }>> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const checklistId = parseWithSchema(EntityIdSchema, rawChecklistId, 'Invalid checklist ID');
  const itemId = parseWithSchema(EntityIdSchema, rawItemId, 'Invalid checklist item ID');
  const input = parseWithSchema(
    CardMutationMetaInputSchema,
    rawInput ?? {},
    'Invalid checklist item deletion payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  return runIdempotentCardMutation({
    db,
    auth,
    cardId,
    scope: 'cards.checklists.items.delete',
    resourceKey: `${cardId}\0${checklistId}\0${itemId}`,
    idempotencyKey: deps.idempotencyKey,
    status: 200,
    ifUpdatedAt: input.ifUpdatedAt,
    note: input.note,
    getNow,
    householdTimezone: deps.householdTimezone,
    apply: (existing, nowIso) => {
      const checklistIndex = existing.checklists.findIndex((chk) => chk.id === checklistId);
      if (checklistIndex === -1) {
        throw new AppError(404, 'CHECKLIST_NOT_FOUND', 'Checklist not found');
      }

      const targetChecklist = existing.checklists[checklistIndex]!;
      const prevItem = targetChecklist.items.find((entry) => entry.id === itemId);
      if (!prevItem) {
        throw new AppError(404, 'CHECKLIST_ITEM_NOT_FOUND', 'Checklist item not found');
      }

      const updatedChecklist: Checklist = {
        ...targetChecklist,
        items: targetChecklist.items.filter((entry) => entry.id !== itemId),
      };

      const nextChecklists = existing.checklists.map((chk, i) =>
        i === checklistIndex ? updatedChecklist : chk,
      );
      const nextCard = nextCardFromChecklists(existing, nextChecklists, nowIso);

      return {
        nextCard,
        action: 'card.checklist_item_deleted',
        diff: {
          checklistItem: {
            from: { checklistId, ...prevItem },
            to: null,
          },
          ...checklistDueDiff(existing, nextCard),
        },
        extra: null,
      };
    },
    toBody: (card) => ({ card }),
  });
}

export async function addCardLinkHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawInput: unknown,
  deps: IdempotentHandlerDeps = {},
): Promise<IdempotentTransactionResult<{ card: PublicCard; link: LinkAttachment }>> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const input = parseWithSchema(
    AddCardLinkInputSchema,
    rawInput,
    'Invalid link attachment payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  return runIdempotentCardMutation({
    db,
    auth,
    cardId,
    scope: 'cards.links.add',
    resourceKey: cardId,
    idempotencyKey: deps.idempotencyKey,
    status: 201,
    ifUpdatedAt: input.ifUpdatedAt,
    note: input.note,
    getNow,
    householdTimezone: deps.householdTimezone,
    apply: (existing, nowIso) => {
      const newLink: LinkAttachment = {
        id: `lnk-${crypto.randomUUID()}`,
        url: input.url,
        label: input.label ?? null,
        createdAt: nowIso,
      };

      const nextCard: Card = {
        ...existing,
        links: [...existing.links, newLink],
        lastTouchedAt: nowIso,
        updatedAt: nowIso,
      };

      return {
        nextCard,
        action: 'card.link_added',
        diff: {
          link: {
            from: null,
            to: newLink,
          },
        },
        extra: newLink,
      };
    },
    toBody: (card, link) => ({ card, link }),
  });
}

export async function deleteCardLinkHandler(
  auth: AuthContext,
  rawCardId: unknown,
  rawLinkId: unknown,
  rawInput: unknown,
  deps: IdempotentHandlerDeps = {},
): Promise<IdempotentTransactionResult<{ card: PublicCard }>> {
  const cardId = parseWithSchema(EntityIdSchema, rawCardId, 'Invalid card ID');
  const linkId = parseWithSchema(EntityIdSchema, rawLinkId, 'Invalid link ID');
  const input = parseWithSchema(
    CardMutationMetaInputSchema,
    rawInput ?? {},
    'Invalid link deletion payload',
  );
  const db = deps.db ?? getDb();
  const getNow = deps.now ?? (() => new Date());

  return runIdempotentCardMutation({
    db,
    auth,
    cardId,
    scope: 'cards.links.delete',
    resourceKey: `${cardId}\0${linkId}`,
    idempotencyKey: deps.idempotencyKey,
    status: 200,
    ifUpdatedAt: input.ifUpdatedAt,
    note: input.note,
    getNow,
    householdTimezone: deps.householdTimezone,
    apply: (existing, nowIso) => {
      const prevLink = existing.links.find((lnk) => lnk.id === linkId);
      if (!prevLink) {
        throw new AppError(404, 'LINK_NOT_FOUND', 'Link attachment not found');
      }

      const nextCard: Card = {
        ...existing,
        links: existing.links.filter((lnk) => lnk.id !== linkId),
        lastTouchedAt: nowIso,
        updatedAt: nowIso,
      };

      return {
        nextCard,
        action: 'card.link_removed',
        diff: {
          link: {
            from: prevLink,
            to: null,
          },
        },
        extra: null,
      };
    },
    toBody: (card) => ({ card }),
  });
}
