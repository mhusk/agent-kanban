import { CardSchema, type Card, type HouseholdNote } from '@agent-kanban/shared';
import type {
  CollectionReference,
  DocumentReference,
  DocumentSnapshot,
  Firestore,
  Query,
  Transaction,
} from 'firebase-admin/firestore';
import { AppError } from './errors.js';

export interface LoadedVisibleCard {
  cardRef: DocumentReference;
  card: Card;
  snap: DocumentSnapshot;
}

/**
 * Parses a Firestore card document against `CardSchema`, returning 500 if the
 * stored record is invalid.
 */
export function parseStoredCard(id: string, rawData: Record<string, unknown>): Card {
  const parsed = CardSchema.safeParse({
    ...rawData,
    id,
  });
  if (!parsed.success) {
    throw new AppError(500, 'INVALID_CARD_RECORD', `Stored card "${id}" failed schema validation`);
  }
  return parsed.data;
}

/**
 * Enforces card existence and visibility isolation. Returns 404 for both missing
 * and unauthorized cards so card IDs are never leaked.
 */
export function assertCardVisible(card: Card | null, ownerUserId: string): Card {
  if (!card || !card.visibleToUserIds.includes(ownerUserId)) {
    throw new AppError(404, 'CARD_NOT_FOUND', 'Card not found');
  }
  return card;
}

/**
 * Enforces note existence and visibility isolation. Returns 404 for both missing
 * and unauthorized notes so note IDs are never leaked.
 */
export function assertNoteVisible(note: HouseholdNote | null, ownerUserId: string): HouseholdNote {
  if (!note || !note.visibleToUserIds.includes(ownerUserId)) {
    throw new AppError(404, 'NOTE_NOT_FOUND', 'Note not found');
  }
  return note;
}

/** Applies the `visibleToUserIds` array-contains filter to a collection query. */
export function visibleCollectionQuery(
  collection: CollectionReference,
  ownerUserId: string,
): Query {
  return collection.where('visibleToUserIds', 'array-contains', ownerUserId);
}

/** Returns a Firestore query scoped to cards visible to `ownerUserId`. */
export function visibleCardsQuery(db: Firestore, ownerUserId: string): Query {
  return visibleCollectionQuery(db.collection('cards'), ownerUserId);
}

/** Returns a Firestore query scoped to notes visible to `ownerUserId`. */
export function visibleNotesQuery(db: Firestore, ownerUserId: string): Query {
  return visibleCollectionQuery(db.collection('notes'), ownerUserId);
}

/**
 * Loads one card document and enforces visibility isolation (404 when missing
 * or unauthorized).
 */
export async function loadVisibleCard(
  db: Firestore,
  ownerUserId: string,
  cardId: string,
): Promise<LoadedVisibleCard> {
  const cardRef = db.collection('cards').doc(cardId);
  const snap = await cardRef.get();
  const card = assertCardVisible(
    snap.exists ? parseStoredCard(snap.id, snap.data() ?? {}) : null,
    ownerUserId,
  );
  return { cardRef, card, snap };
}

/**
 * Loads one card document inside a Firestore transaction and enforces visibility
 * isolation (404 when missing or unauthorized).
 */
export async function loadVisibleCardInTransaction(
  tx: Transaction,
  db: Firestore,
  ownerUserId: string,
  cardId: string,
): Promise<LoadedVisibleCard> {
  const cardRef = db.collection('cards').doc(cardId);
  const snap = await tx.get(cardRef);
  const card = assertCardVisible(
    snap.exists ? parseStoredCard(snap.id, snap.data() ?? {}) : null,
    ownerUserId,
  );
  return { cardRef, card, snap };
}
