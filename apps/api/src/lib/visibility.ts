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

export const CARD_PUBLIC_STORED_FIELD_MAP: Record<
  Exclude<keyof Card, 'id' | 'searchTokens'>,
  true
> = {
  title: true,
  description: true,
  status: true,
  tags: true,
  assignedUserIds: true,
  awareUserIds: true,
  visibleToUserIds: true,
  priorityScore: true,
  priorityReason: true,
  priorityEscalation: true,
  priorityEscalatedNotifiedAt: true,
  due: true,
  dueFirm: true,
  dueHasTime: true,
  nextActionAt: true,
  nextActionReason: true,
  actionableFrom: true,
  recurrence: true,
  pinned: true,
  sortOrder: true,
  deferUntil: true,
  followUpAt: true,
  waitingOn: true,
  checkBackAt: true,
  checkBackNotifiedAt: true,
  lastCompletedAt: true,
  links: true,
  shipments: true,
  linkedNoteIds: true,
  checklists: true,
  commentCount: true,
  archived: true,
  enteredStatusAt: true,
  lastTouchedAt: true,
  createdBy: true,
  createdAt: true,
  updatedAt: true,
  trelloUrl: true,
  trelloShortLink: true,
  dueSoonNotifiedAt: true,
  overdueNotifiedAt: true,
};

/** All stored Card fields except `id` (doc key) and `searchTokens` (up to 500 strings). */
export const CARD_PUBLIC_STORED_FIELDS = Object.keys(
  CARD_PUBLIC_STORED_FIELD_MAP,
) as readonly (keyof typeof CARD_PUBLIC_STORED_FIELD_MAP)[];

/** Fields needed to filter, sort, parse, and render compact `list_cards` rows. */
export const COMPACT_LIST_CARD_FIELDS = [
  'title',
  'status',
  'tags',
  'assignedUserIds',
  'awareUserIds',
  'visibleToUserIds',
  'priorityScore',
  'priorityReason',
  'priorityEscalation',
  'due',
  'dueFirm',
  'dueHasTime',
  'nextActionAt',
  'nextActionReason',
  'actionableFrom',
  'recurrence',
  'pinned',
  'sortOrder',
  'deferUntil',
  'followUpAt',
  'waitingOn',
  'checkBackAt',
  'checkBackNotifiedAt',
  'archived',
  'enteredStatusAt',
  'lastTouchedAt',
  'createdBy',
  'createdAt',
  'updatedAt',
  'trelloShortLink',
] as const satisfies ReadonlyArray<keyof typeof CARD_PUBLIC_STORED_FIELD_MAP>;

/** Narrow phase-1 fields for paginated full `list_cards` scans (excludes heavy payloads). */
export const LIST_SCAN_CARD_FIELDS = [
  'title',
  'status',
  'tags',
  'assignedUserIds',
  'awareUserIds',
  'visibleToUserIds',
  'priorityScore',
  'priorityReason',
  'priorityEscalation',
  'due',
  'dueFirm',
  'dueHasTime',
  'recurrence',
  'pinned',
  'sortOrder',
  'deferUntil',
  'archived',
  'enteredStatusAt',
  'lastTouchedAt',
  'createdBy',
  'createdAt',
  'updatedAt',
  'linkedNoteIds',
] as const satisfies ReadonlyArray<keyof typeof CARD_PUBLIC_STORED_FIELD_MAP>;

/** Fields needed for phase-1 compact `get_workspace_snapshot` scans (checklists/links hydrated for page items). */
export const COMPACT_SNAPSHOT_CARD_FIELDS = [
  ...COMPACT_LIST_CARD_FIELDS,
] as const satisfies ReadonlyArray<keyof typeof CARD_PUBLIC_STORED_FIELD_MAP>;

/** Fields hydrated in phase 2 for compact `get_workspace_snapshot` page items. */
export const SNAPSHOT_COMPACT_HYDRATION_FIELDS = [
  'visibleToUserIds',
  'checklists',
  'links',
] as const satisfies ReadonlyArray<keyof typeof CARD_PUBLIC_STORED_FIELD_MAP>;

/** Narrow phase-1 fields for full `get_workspace_snapshot` scans (excludes heavy payloads). */
export const SNAPSHOT_FULL_SCAN_CARD_FIELDS = [
  ...LIST_SCAN_CARD_FIELDS,
  'commentCount',
] as const satisfies ReadonlyArray<keyof typeof CARD_PUBLIC_STORED_FIELD_MAP>;

/** Minimal fields projected for unarchived `done` cards when computing snapshot tags/recurring counts. */
export const SNAPSHOT_DONE_METADATA_FIELDS = [
  'tags',
  'recurrence',
  'deferUntil',
  'updatedAt',
] as const satisfies ReadonlyArray<keyof typeof CARD_PUBLIC_STORED_FIELD_MAP>;

/** Minimal fields scanned during phase 1 of `search_cards`. */
export const SEARCH_SCAN_CARD_FIELDS = [
  'searchTokens',
  'visibleToUserIds',
  'updatedAt',
  'createdAt',
  'linkedNoteIds',
] as const;

/** Applies a Firestore field mask when supported by the query implementation. */
export function selectQueryFields(query: Query, fields: readonly string[]): Query {
  if (typeof (query as Partial<Query>).select === 'function') {
    return query.select(...fields);
  }
  return query;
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
