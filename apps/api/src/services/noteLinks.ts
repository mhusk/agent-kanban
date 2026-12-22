import type { Firestore, Transaction } from 'firebase-admin/firestore';
import {
  CardSchema,
  HouseholdNoteSchema,
  MAX_ENTITY_LINKS,
  type Card,
  type EventActor,
  type HouseholdNote,
} from '@agent-kanban/shared';
import { AppError } from '../lib/errors.js';
import type { AuthContext } from '../types/express.js';
import { buildActivityEntry, computeFieldDiff, writeActivityInTransaction } from './activity.js';
import { writeEventInTransaction } from './events.js';

type LinkCollection = 'notes' | 'cards';

export interface VisibleLinkChange {
  next: string[];
  added: string[];
  removed: string[];
}

/**
 * Keeps stored link ids the caller cannot see and replaces the visible set.
 * `hiddenIds` must already exclude every requested id.
 */
export function replaceVisibleLinks(
  existing: readonly string[],
  requested: readonly string[],
  hiddenIds: ReadonlySet<string>,
): VisibleLinkChange {
  const hidden: string[] = [];
  const seenHidden = new Set<string>();
  for (const id of existing) {
    if (hiddenIds.has(id) && !seenHidden.has(id)) {
      seenHidden.add(id);
      hidden.push(id);
    }
  }

  const requestedUnique: string[] = [];
  const seenRequested = new Set<string>();
  for (const id of requested) {
    if (!seenRequested.has(id)) {
      seenRequested.add(id);
      requestedUnique.push(id);
    }
  }

  const next: string[] = [];
  const seenNext = new Set<string>();
  for (const id of [...hidden, ...requestedUnique]) {
    if (!seenNext.has(id)) {
      seenNext.add(id);
      next.push(id);
    }
  }

  const existingSet = new Set(existing);
  const nextSet = new Set(next);
  return {
    next,
    added: next.filter((id) => !existingSet.has(id)),
    removed: existing.filter((id) => !nextSet.has(id)),
  };
}

export function nextPeerLinks(
  existing: readonly string[],
  peerId: string,
  action: 'add' | 'remove',
): string[] {
  if (action === 'remove') {
    return existing.filter((id) => id !== peerId);
  }
  if (existing.includes(peerId)) {
    return [...existing];
  }
  if (existing.length >= MAX_ENTITY_LINKS) {
    throw new AppError(400, 'VALIDATION_ERROR', `Cannot link more than ${MAX_ENTITY_LINKS} items`);
  }
  return [...existing, peerId];
}

export function toEventActor(
  auth: Pick<AuthContext, 'actorType' | 'userId' | 'agentName' | 'platform'>,
): EventActor {
  return {
    actorType: auth.actorType,
    actorId: auth.userId,
    agentName: auth.agentName ?? null,
    platform: auth.platform ?? null,
  };
}

function monotonicIso(previousIso: string, now: Date): string {
  const prevMs = Date.parse(previousIso);
  const nowMs = now.getTime();
  if (Number.isFinite(prevMs) && nowMs <= prevMs) {
    return new Date(prevMs + 1).toISOString();
  }
  return now.toISOString();
}

export function parseStoredHouseholdNote(
  id: string,
  rawData: Record<string, unknown>,
): HouseholdNote {
  const parsed = HouseholdNoteSchema.safeParse({
    ...rawData,
    id,
  });
  if (!parsed.success) {
    throw new AppError(500, 'INVALID_NOTE_RECORD', `Stored note "${id}" failed schema validation`);
  }
  return parsed.data;
}

function parseStoredCardRecord(id: string, rawData: Record<string, unknown>): Card {
  const parsed = CardSchema.safeParse({
    ...rawData,
    id,
  });
  if (!parsed.success) {
    throw new AppError(500, 'INVALID_CARD_RECORD', `Stored card "${id}" failed schema validation`);
  }
  return parsed.data;
}

function notFoundError(collection: LinkCollection): AppError {
  if (collection === 'notes') {
    return new AppError(404, 'NOTE_NOT_FOUND', 'Note not found');
  }
  return new AppError(404, 'CARD_NOT_FOUND', 'Card not found');
}

async function loadDocs(
  tx: Transaction,
  db: Firestore,
  collection: LinkCollection,
  ids: readonly string[],
): Promise<Map<string, HouseholdNote | Card | null>> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  const loaded = new Map<string, HouseholdNote | Card | null>();
  if (uniqueIds.length === 0) {
    return loaded;
  }

  const refs = uniqueIds.map((id) => db.collection(collection).doc(id));
  const snaps = await tx.getAll(...refs);
  for (const snap of snaps) {
    if (!snap.exists) {
      loaded.set(snap.id, null);
      continue;
    }
    const data = snap.data() ?? {};
    loaded.set(
      snap.id,
      collection === 'notes'
        ? parseStoredHouseholdNote(snap.id, data)
        : parseStoredCardRecord(snap.id, data),
    );
  }
  return loaded;
}

function visibleIdSet(
  loaded: ReadonlyMap<string, { visibleToUserIds: readonly string[] } | null>,
  ownerUserId: string,
): Set<string> {
  const visible = new Set<string>();
  for (const [id, doc] of loaded) {
    if (doc && doc.visibleToUserIds.includes(ownerUserId)) {
      visible.add(id);
    }
  }
  return visible;
}

export async function visibleEntityIds(
  db: Firestore,
  ownerUserId: string,
  collection: LinkCollection,
  ids: readonly string[],
): Promise<Set<string>> {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      uniqueIds.push(id);
    }
  }
  const visible = new Set<string>();
  if (uniqueIds.length === 0) {
    return visible;
  }

  const chunks: string[][] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += 100) {
    chunks.push(uniqueIds.slice(offset, offset + 100));
  }

  const chunkSnaps = await Promise.all(
    chunks.map((slice) => {
      const refs = slice.map((id) => db.collection(collection).doc(id));
      return db.getAll(...refs, { fieldMask: ['visibleToUserIds'] });
    }),
  );

  for (const snaps of chunkSnaps) {
    for (const snap of snaps) {
      if (!snap.exists) {
        continue;
      }
      const visibleTo = snap.data()?.visibleToUserIds;
      if (Array.isArray(visibleTo) && visibleTo.includes(ownerUserId)) {
        visible.add(snap.id);
      }
    }
  }
  return visible;
}

export interface PreparedLinkWrites {
  nextNoteIds: string[];
  nextCardIds: string[];
  write: (tx: Transaction) => void;
}

/**
 * Reads link targets and returns the next id lists plus a write callback.
 * Call `write` only after every transaction read has finished.
 * Note targets get `linkedNoteIds` / `linkedCardIds` updates and no events.
 * Card targets get `linkedNoteIds` updates, card activity, and a card event
 * (suppressed when the actor is an agent). Card `lastTouchedAt` is unchanged.
 */
export async function prepareNoteLinkWrites(args: {
  tx: Transaction;
  db: Firestore;
  auth: AuthContext;
  noteId: string;
  existingNoteIds: readonly string[];
  existingCardIds: readonly string[];
  requestedNoteIds: readonly string[] | undefined;
  requestedCardIds: readonly string[] | undefined;
  now: Date;
}): Promise<PreparedLinkWrites> {
  if (args.requestedNoteIds?.includes(args.noteId)) {
    throw new AppError(400, 'VALIDATION_ERROR', 'A note cannot link to itself');
  }

  const noteIds = [...args.existingNoteIds, ...(args.requestedNoteIds ?? [])].filter(
    (id) => id !== args.noteId,
  );
  const cardIds = [...args.existingCardIds, ...(args.requestedCardIds ?? [])];
  const notes = await loadDocs(args.tx, args.db, 'notes', noteIds);
  const cards = await loadDocs(args.tx, args.db, 'cards', cardIds);
  const visibleNotes = visibleIdSet(notes, args.auth.ownerUserId);
  const visibleCards = visibleIdSet(cards, args.auth.ownerUserId);

  const requestedNotes = args.requestedNoteIds;
  const requestedCards = args.requestedCardIds;
  if (requestedNotes !== undefined) {
    for (const id of requestedNotes) {
      if (!visibleNotes.has(id)) {
        throw notFoundError('notes');
      }
    }
  }
  if (requestedCards !== undefined) {
    for (const id of requestedCards) {
      if (!visibleCards.has(id)) {
        throw notFoundError('cards');
      }
    }
  }

  const noteChange =
    requestedNotes === undefined
      ? { next: [...args.existingNoteIds], added: [], removed: [] }
      : replaceVisibleLinks(
          args.existingNoteIds,
          requestedNotes,
          new Set(args.existingNoteIds.filter((id) => !visibleNotes.has(id))),
        );
  const cardChange =
    requestedCards === undefined
      ? { next: [...args.existingCardIds], added: [], removed: [] }
      : replaceVisibleLinks(
          args.existingCardIds,
          requestedCards,
          new Set(args.existingCardIds.filter((id) => !visibleCards.has(id))),
        );

  const noteWrites: HouseholdNote[] = [];
  for (const id of noteChange.added) {
    noteWrites.push(touchPeerNote(notes.get(id), args.noteId, 'add', 'linkedNoteIds', args));
  }
  for (const id of noteChange.removed) {
    const loaded = notes.get(id);
    if (!loaded || !('body' in loaded)) {
      continue;
    }
    noteWrites.push(touchPeerNote(loaded, args.noteId, 'remove', 'linkedNoteIds', args));
  }

  const cardWrites: Card[] = [];
  for (const id of cardChange.added) {
    cardWrites.push(touchPeerCard(cards.get(id), args.noteId, 'add', args));
  }
  for (const id of cardChange.removed) {
    const loaded = cards.get(id);
    if (!loaded || !('status' in loaded)) {
      continue;
    }
    cardWrites.push(touchPeerCard(loaded, args.noteId, 'remove', args));
  }

  return {
    nextNoteIds: noteChange.next,
    nextCardIds: cardChange.next,
    write: (tx) => {
      for (const note of noteWrites) {
        tx.set(args.db.collection('notes').doc(note.id), note);
      }
      for (const card of cardWrites) {
        const before = cards.get(card.id);
        if (!before || !('status' in before)) {
          continue;
        }
        const nowIso = card.updatedAt;
        const diff = computeFieldDiff(before, card, ['linkedNoteIds']);
        const activity = buildActivityEntry({
          cardId: card.id,
          visibleToUserIds: card.visibleToUserIds,
          auth: args.auth,
          action: 'card.updated',
          diff,
          createdAt: nowIso,
        });
        tx.set(args.db.collection('cards').doc(card.id), card);
        writeActivityInTransaction(tx, args.db, activity);
        writeEventInTransaction(tx, args.db, {
          type: 'card.updated',
          card,
          auth: args.auth,
          payload: { diff },
          createdAt: nowIso,
        });
      }
    },
  };
}

function touchPeerNote(
  loaded: HouseholdNote | Card | null | undefined,
  peerId: string,
  action: 'add' | 'remove',
  field: 'linkedNoteIds' | 'linkedCardIds',
  args: { auth: AuthContext; now: Date },
): HouseholdNote {
  if (!loaded || !('body' in loaded)) {
    throw notFoundError('notes');
  }
  const nowIso = monotonicIso(loaded.updatedAt, args.now);
  const nextLinks = nextPeerLinks(loaded[field], peerId, action);
  return HouseholdNoteSchema.parse({
    ...loaded,
    [field]: nextLinks,
    updatedAt: nowIso,
    updatedBy: toEventActor(args.auth),
  });
}

function touchPeerCard(
  loaded: HouseholdNote | Card | null | undefined,
  noteId: string,
  action: 'add' | 'remove',
  args: { auth: AuthContext; now: Date },
): Card {
  if (!loaded || !('status' in loaded)) {
    throw notFoundError('cards');
  }
  const nowIso = monotonicIso(loaded.updatedAt, args.now);
  return CardSchema.parse({
    ...loaded,
    linkedNoteIds: nextPeerLinks(loaded.linkedNoteIds, noteId, action),
    updatedAt: nowIso,
  });
}

export async function prepareCardNoteLinkWrites(args: {
  tx: Transaction;
  db: Firestore;
  auth: AuthContext;
  cardId: string;
  existingNoteIds: readonly string[];
  requestedNoteIds: readonly string[];
  now: Date;
}): Promise<{ nextNoteIds: string[]; write: (tx: Transaction) => void }> {
  const notes = await loadDocs(args.tx, args.db, 'notes', [
    ...args.existingNoteIds,
    ...args.requestedNoteIds,
  ]);
  const visibleNotes = visibleIdSet(notes, args.auth.ownerUserId);
  for (const id of args.requestedNoteIds) {
    if (!visibleNotes.has(id)) {
      throw notFoundError('notes');
    }
  }
  const change = replaceVisibleLinks(
    args.existingNoteIds,
    args.requestedNoteIds,
    new Set(args.existingNoteIds.filter((id) => !visibleNotes.has(id))),
  );
  const noteWrites: HouseholdNote[] = [];
  for (const id of change.added) {
    noteWrites.push(touchPeerNote(notes.get(id), args.cardId, 'add', 'linkedCardIds', args));
  }
  for (const id of change.removed) {
    const loaded = notes.get(id);
    if (!loaded || !('body' in loaded)) {
      continue;
    }
    noteWrites.push(touchPeerNote(loaded, args.cardId, 'remove', 'linkedCardIds', args));
  }

  return {
    nextNoteIds: change.next,
    write: (tx) => {
      for (const note of noteWrites) {
        tx.set(args.db.collection('notes').doc(note.id), note);
      }
    },
  };
}
